/**
 * The ticket store: the single source of truth for which thread is the
 * orchestrator and which worker thread owns which task.
 *
 * Authorization depends on it (tools check the calling thread against it,
 * never against thread metadata), and `bb.agents.configure` must answer
 * synchronously, so the store keeps an in-memory copy and persists every
 * change to plugin KV. Mutations run one at a time, and each runs a rule
 * from ticket-transitions.ts or ticket-claims.ts on a draft of the latest
 * state. That makes every transition atomic: concurrent events, tool
 * calls and drains cannot claim the same ticket twice or revive a closed
 * one. This file only picks which ticket a rule applies to, then saves
 * and announces; every guard and change is a rule in one of those two
 * files.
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
import {
  type Accept,
  applyAccept,
  applyFollowUp,
  applyRetry,
  type Claim,
  type ClaimUndo,
  canRevert,
  type Retry,
  revertClaim,
} from "./ticket-claims.ts";
import {
  type NewTicket,
  type PluginState,
  stateSchema,
  type Ticket,
  type UnfinishedIssue,
} from "./ticket-model.ts";
import { TicketStateError } from "./ticket-state-error.ts";
import {
  addTicket,
  attachWorker,
  byUpdatedAt,
  canFail,
  claimNext,
  closeTicket,
  failTicket,
  forgetRelatedThread,
  holdAccept,
  isOpen,
  isSettling,
  isUnchangedSince,
  loseWorker,
  markWorking,
  nameFailure,
  pruneClosed,
  type Report,
  recordReport,
  requeueUnstarted,
  settleTurn,
} from "./ticket-transitions.ts";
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

class TicketStore {
  private state: PluginState = freshState();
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

  ticket(id: string): Ticket | undefined {
    return this.state.tickets.find((ticket) => ticket.id === id);
  }

  /** All stored tickets (open and recently closed) for read-only reference resolution. */
  allTickets(): readonly Ticket[] {
    return this.state.tickets;
  }

  /** The open ticket a worker thread serves; a closed ticket's worker has no authority. */
  openTicketByWorker(threadId: string): Ticket | undefined {
    return findOpen(this.state, (ticket) => ticket.workerThreadId === threadId);
  }

  openTickets(): readonly Ticket[] {
    return this.state.tickets.filter(isOpen);
  }

  /** The most recently closed tickets, newest last. */
  recentlyClosed(limit: number): readonly Ticket[] {
    return this.state.tickets
      .filter((ticket) => !isOpen(ticket))
      .sort(byUpdatedAt)
      .slice(-limit);
  }

  /** Accepted tickets whose worker came back `ready` but whose Linear check never ran. */
  unsettledAccepts(): readonly Ticket[] {
    return this.openTickets().filter(
      (ticket) => ticket.acceptPending && ticket.stage === "ready" && ticket.acceptHold === null,
    );
  }

  /** Tickets holding a worker slot. */
  workingTickets(): readonly Ticket[] {
    return this.state.tickets.filter((ticket) => ticket.stage === "working");
  }

  /** Open tickets linked to a worker thread, whatever their stage; each one's thread may be gone. */
  ticketsWithWorkers(): readonly Ticket[] {
    return this.openTickets().filter((ticket) => ticket.workerThreadId !== null);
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

  createTicket(fields: NewTicket): Promise<Ticket> {
    return this.mutate((state) => structuredClone(addTicket(state, fields)));
  }

  /** See `claimNext`; the claim and the limit check share one write. */
  claimNextQueued(limit: number): Promise<Ticket | undefined> {
    return this.mutate((state) => {
      const claimed = claimNext(state, limit);
      return claimed === undefined ? undefined : structuredClone(claimed);
    });
  }

  /**
   * Links the worker a launch spawned for the ticket it claimed. Undefined:
   * the ticket changed while the spawn ran (see `isUnchangedSince`), so the
   * worker is not linked and the caller must release it.
   */
  async attachWorker(claimed: Ticket, threadId: string): Promise<Ticket | undefined> {
    const changed = await this.changeOpen(
      (ticket) => ticket.id === claimed.id && isUnchangedSince(ticket, claimed),
      (ticket) => attachWorker(ticket, threadId),
    );
    return changed?.ticket;
  }

  /**
   * The launch of a claimed ticket could not start its worker; the ticket
   * keeps no worker, so a follow-up can retry it. Undefined: the ticket
   * changed while the spawn ran (see `isUnchangedSince`), so this failure
   * is not the ticket's and nothing is recorded.
   */
  async failLaunch(claimed: Ticket, summary: string): Promise<Ticket | undefined> {
    const changed = await this.changeOpen(
      (ticket) => ticket.id === claimed.id && isUnchangedSince(ticket, claimed) && canFail(ticket),
      (ticket) => failTicket(ticket, summary),
    );
    return changed?.ticket;
  }

  /** See `forgetRelatedThread` in ticket-transitions.ts. */
  forgetRelatedThread(threadId: string): Promise<void> {
    return this.mutate((state) => forgetRelatedThread(state, threadId));
  }

  /** Undefined: the ticket closed before the report arrived. */
  recordReport(id: string, report: Report): Promise<Ticket | undefined> {
    return this.change(id, (ticket) => recordReport(ticket, report));
  }

  async markActive(threadId: string): Promise<void> {
    await this.changeOpen((ticket) => ticket.workerThreadId === threadId, markWorking);
  }

  /** A worker turn ended; see `settleTurn`. Undefined: nothing settled. */
  async settleTurn(
    threadId: string,
    lastAssistantText: string | null,
  ): Promise<{ ticket: Ticket; reported: boolean } | undefined> {
    const changed = await this.changeOpen(
      (ticket) => ticket.workerThreadId === threadId && isSettling(ticket),
      (ticket) => settleTurn(ticket, lastAssistantText),
    );
    return changed && { ticket: changed.ticket, reported: changed.result };
  }

  /**
   * Settles the turn end that saw the ticket as `seen`, only if the ticket
   * has not changed since: a caller that read bb in between must not
   * settle over a turn that started meanwhile. Undefined: nothing settled.
   */
  async settleTurnSeen(
    seen: Ticket,
    lastAssistantText: string | null,
  ): Promise<{ ticket: Ticket; reported: boolean } | undefined> {
    const changed = await this.changeOpen(
      (ticket) => ticket.id === seen.id && isSettling(ticket) && isUnchangedSince(ticket, seen),
      (ticket) => settleTurn(ticket, lastAssistantText),
    );
    return changed && { ticket: changed.ticket, reported: changed.result };
  }

  /** A worker's turn failed. Undefined: already failed, or no open ticket has this worker. */
  async failByWorker(threadId: string, summary: string): Promise<Ticket | undefined> {
    const changed = await this.changeOpen(
      (ticket) => ticket.workerThreadId === threadId && canFail(ticket),
      (ticket) => failTicket(ticket, summary),
    );
    return changed?.ticket;
  }

  /**
   * Gives a failure its cause, which the supervisor learns after the
   * ticket failed. Undefined: the ticket changed since `failed` (a rerun
   * started, the user sent a message, it closed), so that failure is no
   * longer its state and the cause would overwrite newer words.
   */
  async nameFailure(failed: Ticket, summary: string): Promise<Ticket | undefined> {
    const changed = await this.changeOpen(
      (ticket) => ticket.id === failed.id && isUnchangedSince(ticket, failed),
      (ticket) => nameFailure(ticket, summary),
    );
    return changed?.ticket;
  }

  /**
   * A worker thread is gone; see `loseWorker`. `result` says whether the
   * ticket failed just now. Undefined: no ticket had this worker. A closed
   * ticket is matched too, so its later resume starts a new worker.
   */
  loseWorker(threadId: string, summary: string): Promise<Changed<boolean> | undefined> {
    return this.changeTicket(
      (state) => state.tickets.find((ticket) => ticket.workerThreadId === threadId),
      (ticket) => loseWorker(ticket, summary),
    );
  }

  /** Applies a user follow-up; see `applyFollowUp` for the rule. */
  followUp(id: string, text: string, turnRuns: boolean): Promise<Claim> {
    return this.mutate((state) =>
      applyFollowUp(
        state.tickets.find((candidate) => candidate.id === id),
        text,
        turnRuns,
      ),
    );
  }

  /**
   * Claims a failed or blocked ticket for another try, within `limit`
   * workers at work; see `applyRetry` for the rule.
   */
  retry(id: string, limit: number): Promise<Retry> {
    return this.mutate((state) => applyRetry(state, id, limit));
  }

  /** Claims a `ready` ticket the user accepted; see `applyAccept` for the rule. */
  accept(id: string, text: string): Promise<Accept> {
    return this.mutate((state) =>
      applyAccept(
        state.tickets.find((candidate) => candidate.id === id),
        text,
      ),
    );
  }

  /**
   * Keeps an accepted ticket open with the reason in view; see
   * `holdAccept`. Undefined: the ticket changed since `seen` (the user
   * wrote, or it closed), so the reason no longer describes it.
   */
  async holdAccept(
    seen: Ticket,
    unfinished: readonly UnfinishedIssue[],
  ): Promise<Ticket | undefined> {
    const changed = await this.changeOpen(
      (ticket) => ticket.id === seen.id && isUnchangedSince(ticket, seen),
      (ticket) => holdAccept(ticket, unfinished),
    );
    return changed?.ticket;
  }

  /**
   * Closes an accepted ticket once its Linear issues are finished.
   * Undefined: the ticket changed since `seen`, so the check that allowed
   * the close no longer describes it.
   */
  async closeAccepted(seen: Ticket): Promise<Ticket | undefined> {
    const changed = await this.changeOpen(
      (ticket) => ticket.id === seen.id && isUnchangedSince(ticket, seen),
      closeTicket,
    );
    return changed?.ticket;
  }

  /** Undoes a claim whose worker could not be set to work, unless the ticket changed since. */
  async revertClaim(id: string, undo: ClaimUndo): Promise<void> {
    await this.changeOpen(
      (ticket) => ticket.id === id && canRevert(ticket, undo),
      (ticket) => revertClaim(ticket, undo),
    );
  }

  close(id: string): Promise<Ticket | undefined> {
    return this.change(id, closeTicket);
  }

  async requeueUnstarted(): Promise<void> {
    await this.mutate(requeueUnstarted);
  }

  private async change(id: string, rule: (ticket: Ticket) => void): Promise<Ticket | undefined> {
    const changed = await this.changeOpen((ticket) => ticket.id === id, rule);
    return changed?.ticket;
  }

  /**
   * Changes one open ticket. Events and reports never change a closed
   * ticket (only a follow-up resumes one), and the match runs on the latest
   * state inside the write, never on an earlier snapshot.
   */
  private changeOpen<R>(
    match: (ticket: Ticket) => boolean,
    rule: (ticket: Ticket) => R,
  ): Promise<Changed<R> | undefined> {
    return this.changeTicket((state) => findOpen(state, match), rule);
  }

  /** Runs one rule on the ticket `find` picks; undefined when it picks none. */
  private changeTicket<R>(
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
  private mutate<T>(change: (state: PluginState) => T): Promise<T>;
  private mutate<T>(
    change: (state: PluginState) => T,
    shouldAbort?: () => boolean,
  ): Promise<T | undefined>;
  private mutate<T>(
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

function findOpen(state: PluginState, match: (ticket: Ticket) => boolean): Ticket | undefined {
  return state.tickets.find((ticket) => match(ticket) && isOpen(ticket));
}

export { TicketStore };
