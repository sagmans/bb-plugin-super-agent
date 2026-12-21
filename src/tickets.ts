/**
 * The ticket store: the single source of truth for which thread is the
 * orchestrator and which worker thread owns which task.
 *
 * Authorization depends on it (tools check the calling thread against it,
 * never against thread metadata), and `bb.agents.configure` must answer
 * synchronously, so the store keeps an in-memory copy and persists every
 * change to plugin KV. Mutations run one at a time, and each runs a rule
 * from ticket-transitions.ts or ticket-claims.ts on a draft of the latest
 * state. Session registration and persistence mechanics live in
 * `src/session-store.ts`.
 */

import { type Changed, findOpen, SessionStore } from "./session-store.ts";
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
import type { NewTicket, Ticket, UnfinishedIssue } from "./ticket-model.ts";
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
  type Report,
  recordReport,
  requeueUnstarted,
  settleTurn,
} from "./ticket-transitions.ts";

class TicketStore extends SessionStore {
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
}

export { TicketStore };
