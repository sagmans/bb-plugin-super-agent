/**
 * The ticket store: the single source of truth for which thread is the
 * orchestrator and which worker thread owns which task.
 *
 * Authorization depends on it (tools check the calling thread against it,
 * never against thread metadata), and `bb.agents.configure` must answer
 * synchronously, so the store keeps an in-memory copy and persists every
 * change to plugin KV. Mutations run one at a time, and each runs a rule
 * from ticket-transitions.ts on a draft of the latest state. That makes
 * every transition atomic: concurrent events, tool calls and drains cannot
 * claim the same ticket twice or revive a closed one. This file only
 * picks which ticket a rule applies to, then saves and announces.
 */

import { STATE_KV_KEY } from "./constants.ts";
import { type NewTicket, type PluginState, stateSchema, type Ticket } from "./ticket-model.ts";
import { TicketStateError } from "./ticket-state-error.ts";
import {
  addTicket,
  applyFollowUp,
  byUpdatedAt,
  canRevert,
  claimNext,
  closeTicket,
  type FollowUp,
  type FollowUpUndo,
  failTicket,
  isOpen,
  markWorking,
  pruneClosed,
  type Report,
  recordReport,
  requeueUnstarted,
  revertFollowUp,
  settleTurn,
  touch,
} from "./ticket-transitions.ts";
import { newNoticeKey } from "./untrusted.ts";

/** A new install's state; the notice key is made here, once, and then persisted. */
function freshState(): PluginState {
  return {
    version: 1,
    orchestratorThreadId: null,
    nextSeq: 1,
    noticeKey: newNoticeKey(),
    tickets: [],
  };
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

  get orchestratorThreadId(): string | null {
    return this.state.orchestratorThreadId;
  }

  /** The secret part of the notice tag. */
  get noticeKey(): string {
    return this.state.noticeKey;
  }

  ticket(id: string): Ticket | undefined {
    return this.state.tickets.find((ticket) => ticket.id === id);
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

  /** Tickets holding a worker slot. */
  workingTickets(): readonly Ticket[] {
    return this.state.tickets.filter((ticket) => ticket.stage === "working");
  }

  async setOrchestrator(threadId: string | null): Promise<void> {
    await this.mutate((state) => {
      state.orchestratorThreadId = threadId;
    });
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
   * Links a spawned worker to its ticket, even one closed while the spawn
   * ran: the caller sees the closed stage and releases the worker.
   */
  attachWorker(id: string, threadId: string): Promise<Ticket | undefined> {
    return this.mutate((state) => {
      const ticket = state.tickets.find((candidate) => candidate.id === id);
      if (ticket === undefined) {
        return;
      }
      ticket.workerThreadId = threadId;
      touch(ticket);
      return structuredClone(ticket);
    });
  }

  /** A worker could not start; the ticket keeps no worker, so a follow-up can retry it. */
  failLaunch(id: string, summary: string): Promise<Ticket | undefined> {
    return this.changeOpen(
      (ticket) => ticket.id === id && ticket.stage !== "failed",
      (ticket) => failTicket(ticket, summary),
    );
  }

  /** Undefined: the ticket closed before the report arrived. */
  recordReport(id: string, report: Report): Promise<Ticket | undefined> {
    return this.change(id, (ticket) => recordReport(ticket, report));
  }

  async markActive(threadId: string): Promise<void> {
    await this.changeOpen((ticket) => ticket.workerThreadId === threadId, markWorking);
  }

  /**
   * A worker turn ended. Only a working ticket settles, so a duplicate or
   * late event cannot overwrite a newer stage. Undefined: nothing settled.
   */
  settleTurn(
    threadId: string,
    lastAssistantText: string | null,
  ): Promise<{ ticket: Ticket; reported: boolean } | undefined> {
    return this.mutate((state) => {
      const ticket = findOpen(
        state,
        (candidate) => candidate.workerThreadId === threadId && candidate.stage === "working",
      );
      if (ticket === undefined) {
        return;
      }
      const reported = settleTurn(ticket, lastAssistantText);
      touch(ticket);
      return { ticket: structuredClone(ticket), reported };
    });
  }

  /** A worker's turn failed, or its thread is gone. Undefined: already failed, or not found. */
  failByWorker(threadId: string, summary: string): Promise<Ticket | undefined> {
    return this.changeOpen(
      (ticket) => ticket.workerThreadId === threadId && ticket.stage !== "failed",
      (ticket) => failTicket(ticket, summary),
    );
  }

  /** Applies a user follow-up; see `applyFollowUp` for the rule. */
  followUp(id: string, text: string): Promise<FollowUp> {
    return this.mutate((state) =>
      applyFollowUp(
        state.tickets.find((candidate) => candidate.id === id),
        text,
      ),
    );
  }

  /** Undoes a follow-up whose message could not be sent, unless the ticket changed since. */
  async revertFollowUp(id: string, undo: FollowUpUndo): Promise<void> {
    await this.changeOpen(
      (ticket) => ticket.id === id && canRevert(ticket, undo),
      (ticket) => revertFollowUp(ticket, undo),
    );
  }

  close(id: string): Promise<Ticket | undefined> {
    return this.change(id, closeTicket);
  }

  async requeueUnstarted(): Promise<void> {
    await this.mutate(requeueUnstarted);
  }

  private change(id: string, apply: (ticket: Ticket) => void): Promise<Ticket | undefined> {
    return this.changeOpen((ticket) => ticket.id === id, apply);
  }

  /**
   * Changes one open ticket. Closed tickets never change again, and the
   * check runs on the latest state inside the write, never on an earlier
   * snapshot. Returns the changed ticket, or undefined when none matched.
   */
  private changeOpen(
    match: (ticket: Ticket) => boolean,
    apply: (ticket: Ticket) => void,
  ): Promise<Ticket | undefined> {
    return this.mutate((state) => {
      const ticket = findOpen(state, match);
      if (ticket === undefined) {
        return;
      }
      apply(ticket);
      touch(ticket);
      return structuredClone(ticket);
    });
  }

  /** Serializes mutations, persists, prunes old closed tickets and announces the change. */
  private mutate<T>(change: (state: PluginState) => T): Promise<T> {
    const run = async (): Promise<T> => {
      const draft = structuredClone(this.state);
      const result = change(draft);
      pruneClosed(draft);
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
