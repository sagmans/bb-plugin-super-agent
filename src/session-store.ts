/**
 * Persistence engine and Super Agent session registry inherited by `TicketStore`
 * (`src/tickets.ts`). Serializes KV writes so concurrent events and tool calls
 * mutate state atomically.
 */

import { STATE_KV_KEY } from "./constants.ts";
import {
  bySessionUpdatedDesc,
  deleteSession,
  isSessionActive,
  markSessionActive,
  markSessionArchived,
  newestActiveSessionId,
  pruneArchivedSessions,
  type SuperAgentSession,
  upsertSession,
} from "./session-model.ts";
import { type PluginState, stateSchema, type Ticket } from "./ticket-model.ts";
import { TicketStateError } from "./ticket-state-error.ts";
import { isOpen, pruneClosed } from "./ticket-transitions.ts";
import { newNoticeKey } from "./untrusted.ts";

/** A new install's state; the notice key is made here, once, and then persisted. */
function freshState(): PluginState {
  return {
    version: 1,
    orchestratorThreadId: null,
    sessions: [],
    nextSeq: 1,
    noticeKey: newNoticeKey(),
    tickets: [],
  };
}

/** A changed ticket, as saved, with what its rule returned. */
interface Changed<R> {
  ticket: Ticket;
  result: R;
}

/** The narrow storage surface the store needs; matches `bb.storage.kv`. */
interface KvLike {
  get: <T>(key: string) => Promise<T | null | undefined>;
  set: (key: string, value: unknown) => Promise<void>;
}

function findOpen(state: PluginState, match: (ticket: Ticket) => boolean): Ticket | undefined {
  return state.tickets.find((ticket) => match(ticket) && isOpen(ticket));
}

class SessionStore {
  protected state: PluginState = freshState();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly kv: KvLike;
  private readonly onChange: () => void;

  /** `onChange` runs after each saved write, so listeners always read saved state. */
  constructor(kv: KvLike, onChange: () => void) {
    this.kv = kv;
    this.onChange = onChange;
  }

  /**
   * Loads persisted state, or saves a fresh one so the notice key survives
   * reloads. Fails closed on corrupt data instead of guessing.
   */
  async load(): Promise<void> {
    const raw = await this.kv.get<unknown>(STATE_KV_KEY);
    if (raw === null || raw === undefined) {
      await this.mutate(() => undefined);
      return;
    }
    const parsed = stateSchema.safeParse(raw);
    if (!parsed.success) {
      throw new TicketStateError(
        `Stored super-agent state under "${STATE_KV_KEY}" is invalid: ${parsed.error.message}`,
        { cause: parsed.error },
      );
    }
    this.state = parsed.data;
  }

  /** Most recently active Super Agent session id, derived centrally from `sessions`. */
  get orchestratorThreadId(): string | null {
    return newestActiveSessionId(this.state.sessions);
  }

  /** All stored Super Agent sessions (active and archived), newest activity first. */
  sessions(): readonly SuperAgentSession[] {
    return this.state.sessions.slice().sort(bySessionUpdatedDesc);
  }

  /** Finds one Super Agent session by thread id, whether active or archived. */
  session(threadId: string): SuperAgentSession | undefined {
    return this.state.sessions.find((candidate) => candidate.threadId === threadId);
  }

  /** True when `threadId` is a registered, currently active (unarchived) Super Agent session. */
  isActiveSession(threadId: string): boolean {
    const found = this.session(threadId);
    return found !== undefined && isSessionActive(found);
  }

  /** Returns the migrated pre-upgrade session id, if one still exists in storage. */
  legacySessionId(): string | null {
    return this.state.sessions.find((candidate) => candidate.legacy)?.threadId ?? null;
  }

  /** Authoritative server-side check: only registered Super Agent threads may call orchestrator tools. */
  isOrchestratorThread(threadId: string): boolean {
    return this.state.sessions.some((candidate) => candidate.threadId === threadId);
  }

  /** Tickets one Super Agent session answers for (both open and closed); see `ownerThreadId`. */
  ticketsForSession(threadId: string): readonly Ticket[] {
    return this.state.tickets.filter((ticket) => this.ownerThreadId(ticket) === threadId);
  }

  /**
   * The Super Agent thread that answers for a ticket: the one that
   * dispatched it, or the migrated pre-upgrade chat for a ticket from
   * before sessions. Notices, the thread's own ticket index and the
   * self-archive check share this one rule, so a thread is asked about
   * exactly the tickets that it sees and that block it.
   */
  ownerThreadId(ticket: Pick<Ticket, "orchestratorThreadId">): string | null {
    return ticket.orchestratorThreadId ?? this.legacySessionId();
  }

  /** The open tickets a Super Agent thread answers for; while any exists, it must stay active. */
  openTicketsOwnedBy(threadId: string): readonly Ticket[] {
    return this.ticketsForSession(threadId).filter(isOpen);
  }

  /** The secret part of the notice tag. */
  get noticeKey(): string {
    return this.state.noticeKey;
  }

  /**
   * Registers a newly spawned Super Agent thread (or refreshes an existing entry) and marks it active.
   * Returns undefined without persisting when `shouldAbort` reports the thread was deleted before write.
   */
  registerSession(
    fields: { threadId: string; title: string },
    shouldAbort?: () => boolean,
  ): Promise<SuperAgentSession | undefined> {
    return this.mutate(
      (state) => structuredClone(upsertSession(state.sessions, fields)),
      shouldAbort,
    );
  }

  /** Advances activity time for an existing session; auto-unarchives when the user sends a follow-up turn. */
  touchSession(threadId: string): Promise<SuperAgentSession | undefined> {
    return this.mutate((state) => {
      const updated = markSessionActive(state.sessions, threadId);
      return updated === undefined ? undefined : structuredClone(updated);
    });
  }

  /** Marks a Super Agent session archived without deleting history or closing its worker tickets. */
  archiveSession(threadId: string, archivedAt?: number): Promise<SuperAgentSession | undefined> {
    return this.mutate((state) => {
      const updated = markSessionArchived(state.sessions, threadId, archivedAt);
      return updated === undefined ? undefined : structuredClone(updated);
    });
  }

  /** Restores an archived Super Agent session back to the Active list. */
  unarchiveSession(threadId: string): Promise<SuperAgentSession | undefined> {
    return this.touchSession(threadId);
  }

  /** Permanently drops a deleted Super Agent thread so it immediately loses tool authority. */
  removeSession(threadId: string): Promise<boolean> {
    return this.mutate((state) => deleteSession(state.sessions, threadId));
  }

  protected async change(id: string, rule: (ticket: Ticket) => void): Promise<Ticket | undefined> {
    const changed = await this.changeOpen((ticket) => ticket.id === id, rule);
    return changed?.ticket;
  }

  /**
   * Changes one open ticket. Events and reports never change a closed
   * ticket (only a follow-up resumes one), and the match runs on the latest
   * state inside the write, never on an earlier snapshot.
   */
  protected changeOpen<R>(
    match: (ticket: Ticket) => boolean,
    rule: (ticket: Ticket) => R,
  ): Promise<Changed<R> | undefined> {
    return this.changeTicket((state) => findOpen(state, match), rule);
  }

  /** Runs one rule on the ticket `find` picks; undefined when it picks none. */
  protected changeTicket<R>(
    find: (state: PluginState) => Ticket | undefined,
    rule: (ticket: Ticket) => R,
  ): Promise<Changed<R> | undefined> {
    return this.mutate((state) => {
      const ticket = find(state);
      if (ticket === undefined) {
        return;
      }
      const result = rule(ticket);
      return { ticket: structuredClone(ticket), result };
    });
  }

  /** Serializes mutations, persists, prunes old closed tickets and announces the change. */
  protected mutate<T>(change: (state: PluginState) => T): Promise<T>;
  protected mutate<T>(
    change: (state: PluginState) => T,
    shouldAbort?: () => boolean,
  ): Promise<T | undefined>;
  protected mutate<T>(
    change: (state: PluginState) => T,
    shouldAbort?: () => boolean,
  ): Promise<T | undefined> {
    const run = async (): Promise<T | undefined> => {
      if (shouldAbort?.() === true) {
        return;
      }
      const draft = structuredClone(this.state);
      const result = change(draft);
      pruneClosed(draft);
      draft.sessions = pruneArchivedSessions(draft.sessions);
      draft.orchestratorThreadId = newestActiveSessionId(draft.sessions);
      await this.kv.set(STATE_KV_KEY, draft);
      this.state = draft;
      this.onChange();
      return result;
    };
    const next = this.queue.then(run, run);
    // Keep the chain alive after a failure; the caller still sees the error.
    this.queue = next.catch(() => undefined);
    return next;
  }
}

export { type Changed, findOpen, type KvLike, SessionStore };
