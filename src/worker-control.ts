/**
 * Messages, wakes and releases the worker of a ticket. Kept apart from the
 * supervisor because these operations share one rule that the rest of the
 * ticket flow does not need: for each ticket, only one of them runs at a
 * time. bb applies archive, stop, unarchive and send as separate calls, so
 * without that rule the release of a ticket that just closed could land
 * after the user's next message and stop the worker it resumed.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isRetryWaiting, isThreadGone } from "./bb-errors.ts";
import {
  RERUN_QUEUED,
  RETRY_MESSAGE,
  RETRY_REASON,
  THREAD_STATUS_FAILED,
  WORKER_DELETED_SUMMARY,
} from "./constants.ts";
import { KeyedLock } from "./keyed-lock.ts";
import { LockTimeoutError } from "./lock-timeout-error.ts";
import { withFields } from "./log.ts";
import { SupervisorError } from "./supervisor-error.ts";
import { type Claim, canRetry } from "./ticket-claims.ts";
import type { Ticket } from "./ticket-model.ts";
import { isOpen } from "./ticket-transitions.ts";
import type { Placement, TicketWorkspaces } from "./ticket-workspaces.ts";
import type { TicketStore } from "./tickets.ts";
import { WorkerCloneError } from "./worker-clone-error.ts";
import { releaseWorker, reviveWorker } from "./workers.ts";

/** Sets a claimed worker to work: the user's words, a retry message, or a rerun of its failed turn. */
type Send = (workerThreadId: string) => Promise<unknown>;

/**
 * The per-ticket worker operations. It changes tickets only through the
 * store and never notifies or drains the queue: a failure here reaches the
 * orchestrator as the error of the tool call that asked for it, and the
 * supervisor, which owns notices and worker slots, drains after each call.
 */
class WorkerControl {
  private readonly bb: BbPluginApi;
  private readonly store: TicketStore;
  /** Where each ticket's worker runs; see `TicketWorkspaces`. */
  private readonly workspaces: TicketWorkspaces;
  /** One lock per ticket id; see the file comment. */
  private readonly lock: KeyedLock;
  /** Woken workers whose message is not sent yet; see `isWaking`. */
  private readonly waking = new Set<string>();
  /** Whether a worker waits for threads it started, so it runs no turn; see `WaitingWorkers`. */
  private readonly isWaiting: (threadId: string) => boolean;

  /**
   * `lockWaitMs`: how long one operation of a ticket waits for the one
   * before it. `isWaiting` comes from the supervisor, which owns the waits.
   */
  constructor(
    bb: BbPluginApi,
    store: TicketStore,
    workspaces: TicketWorkspaces,
    options: { lockWaitMs: number; isWaiting: (threadId: string) => boolean },
  ) {
    this.bb = bb;
    this.isWaiting = options.isWaiting;
    this.store = store;
    this.workspaces = workspaces;
    this.lock = new KeyedLock(options.lockWaitMs);
  }

  /**
   * Whether a resumed ticket's worker still waits for its message. A turn
   * end that bb reports for it meanwhile is not a turn end: it is bb
   * settling the stop or the workspace restore that came before the
   * message, and it must not settle the ticket the claim just reopened.
   * A failure is never ignored this way: a wake that fails does so before
   * the claim, so a failure after it belongs to the new turn.
   */
  isWaking(threadId: string): boolean {
    return this.waking.has(threadId);
  }

  /**
   * Applies one user follow-up: wakes a released worker, claims the
   * ticket, and sends the message. The caller drains the queue afterwards,
   * outside the ticket's lock, because a launch settles its worker through
   * the same lock.
   */
  followUp(ticketId: string, text: string): Promise<Ticket> {
    return this.exclusive(ticketId, () => this.resume(ticketId, text));
  }

  /**
   * Asks the worker of a `ready` ticket the user accepted to finish its
   * Linear issues before the ticket closes. A `ready` ticket is open, so
   * its worker needs no wake. The caller drains the queue afterwards, as
   * for `followUp`.
   */
  accept(ticketId: string, text: string): Promise<Ticket> {
    return this.exclusive(ticketId, async () => {
      const claim = await this.store.accept(ticketId, text);
      if (claim.kind === "refused") {
        throw new SupervisorError(
          `Ticket ${ticketId} is ${claim.stage} now, so it was not accepted. Look at it again and accept it when it is ready.`,
        );
      }
      return this.setToWork(ticketId, claim, (threadId) => this.sendText(threadId, text));
    });
  }

  /**
   * Tries a failed or blocked ticket again. A worker whose last turn
   * failed in bb runs that turn again; any other worker is told to try
   * again; a ticket with no worker is queued for a new one. `readLimit`
   * gives the worker limit, which a retry never passes; it is read at the
   * claim, because the wait for the ticket's lock can outlast a change of
   * the setting. The caller drains the queue afterwards, as for `followUp`.
   */
  retry(ticketId: string, readLimit: () => number): Promise<Ticket> {
    return this.exclusive(ticketId, () => this.tryAgain(ticketId, readLimit));
  }

  /**
   * Releases the worker of a ticket if the ticket is closed, for callers
   * outside the ticket's lock. A release that cannot get the lock in time
   * is logged and skipped: the ticket is closed either way, and the
   * callers still have a queue to drain. Any other error is a defect and
   * propagates.
   */
  async releaseIfClosed(ticketId: string): Promise<void> {
    try {
      await this.lock.run(ticketId, () => this.releaseClosedTicket(ticketId));
    } catch (cause) {
      if (!(cause instanceof LockTimeoutError)) {
        throw cause;
      }
      this.bb.log.error(
        withFields(
          "ticket release skipped: a closed ticket may still hold a running worker or its clone",
          {
            ticketId,
            cause: String(cause),
          },
        ),
      );
    }
  }

  /**
   * The folder a new worker of the ticket starts in, made under the
   * ticket's lock: a close that arrives meanwhile must not check or
   * remove a clone that git still writes. That close waits for the clone,
   * and gives up after the lock wait; the launch then finds the ticket
   * closed and releases it. The thread start that follows is outside the
   * lock, so a close never waits for a worker to start.
   */
  prepareWorkspace(ticket: Ticket): Promise<Placement> {
    return this.exclusive(ticket.id, () => this.workspaces.place(ticket));
  }

  /**
   * Runs one worker operation of a ticket at a time; a wait that is too
   * long is a refusal. Open to the archive check (`ArchivedWorkers`),
   * which closes a ticket and so must take its turn with the messages
   * and releases here.
   */
  async exclusive<T>(ticketId: string, task: () => Promise<T>): Promise<T> {
    try {
      return await this.lock.run(ticketId, task);
    } catch (cause) {
      if (cause instanceof LockTimeoutError) {
        throw new SupervisorError(
          `Ticket ${ticketId} is busy with an earlier request. Try again in a moment.`,
          { cause },
        );
      }
      throw cause;
    }
  }

  /** One follow-up, inside the ticket's lock: wake a released worker, claim the ticket, send. */
  private async resume(ticketId: string, text: string): Promise<Ticket> {
    const woken = await this.wake(this.store.ticket(ticketId));
    // Marked before the claim: once the ticket is open again, a turn end
    // that bb reports for the wake would settle it; see `isWaking`.
    if (woken !== null) {
      this.waking.add(woken);
    }
    try {
      const workerThreadId = this.store.ticket(ticketId)?.workerThreadId ?? null;
      const turnRuns = workerThreadId === null || !this.isWaiting(workerThreadId);
      const claim = await this.store.followUp(ticketId, text, turnRuns);
      return await this.setToWork(ticketId, claim, (threadId) => this.sendText(threadId, text));
    } finally {
      if (woken !== null) {
        this.waking.delete(woken);
      }
      // A follow-up can leave a closed ticket with a running worker: a
      // close that ran during the send was answered by a message that woke
      // the worker again, and an undone resume has already unarchived it.
      await this.releaseClosedTicket(ticketId);
    }
  }

  /** One retry, inside the ticket's lock. */
  private async tryAgain(ticketId: string, readLimit: () => number): Promise<Ticket> {
    const ticket = this.store.ticket(ticketId);
    // The claim below refuses a ticket that cannot be tried again; its
    // worker is not even looked up, so a refusal for the stage changes
    // nothing.
    const workerThreadId = ticket !== undefined && canRetry(ticket) ? ticket.workerThreadId : null;
    // Read before the claim, so only a failed send has a claim to undo.
    const rerun = workerThreadId !== null && (await this.turnFailed(workerThreadId, ticketId));
    const send: Send = rerun
      ? (threadId) => this.rerunTurn(threadId, ticketId)
      : (threadId) => this.sendText(threadId, RETRY_MESSAGE);
    const limit = readLimit();
    const claim = await this.store.retry(ticketId, limit);
    if (claim.kind === "refused") {
      throw new SupervisorError(
        `Ticket ${ticketId} is ${claim.stage}. Only a failed or blocked ticket can be tried again.`,
      );
    }
    if (claim.kind === "busy") {
      throw new SupervisorError(
        `No worker slot is free (limit ${limit}). Tickets in the queue go first; try ticket ${ticketId} again when a slot stays free.`,
      );
    }
    return this.setToWork(ticketId, claim, send);
  }

  /**
   * Runs a worker's failed turn again. bb may hold the rerun in its own
   * queue (the host is offline, the thread is busy); the ticket then
   * shows `working` before a turn runs, so the wait is logged for whoever
   * asks why.
   */
  private async rerunTurn(threadId: string, ticketId: string): Promise<void> {
    const rerun = await this.bb.sdk.threads.retry({ threadId, reason: RETRY_REASON });
    if (rerun.delivery === RERUN_QUEUED) {
      this.bb.log.warn(
        withFields("worker rerun waits in bb's queue", {
          ticketId,
          threadId,
          waitingOn: rerun.waitingOn.kind,
        }),
      );
    }
  }

  /**
   * Whether the worker's last turn failed in bb, which is when bb can run
   * that turn again with the input it already has. A worker that is gone
   * is forgotten, so the claim that follows queues the ticket for a new one.
   */
  private async turnFailed(threadId: string, ticketId: string): Promise<boolean> {
    try {
      const thread = await this.bb.sdk.threads.get({ threadId });
      if (thread.deletedAt === null) {
        return thread.status === THREAD_STATUS_FAILED;
      }
    } catch (cause) {
      if (!isThreadGone(cause)) {
        throw new SupervisorError(
          `Could not look up the worker of ticket ${ticketId}. Try again in a moment.`,
          { cause },
        );
      }
    }
    await this.store.loseWorker(threadId, WORKER_DELETED_SUMMARY);
    return false;
  }

  /** Turns a claim into an action or a refusal; `send` sets the worker the claim names to work. */
  private async setToWork(ticketId: string, claim: Claim, send: Send): Promise<Ticket> {
    switch (claim.kind) {
      case "missing":
        throw new SupervisorError(`No ticket ${ticketId}.`);
      case "starting":
        throw new SupervisorError(
          `Ticket ${ticketId} is starting its worker. Try again in a moment.`,
        );
      case "queued":
        return claim.ticket;
      default:
        break;
    }
    await this.deliver(claim, send);
    return claim.ticket;
  }

  /** The user's words, or the plugin's retry message, as a message to a worker. */
  private sendText(threadId: string, text: string): Promise<unknown> {
    return this.bb.sdk.threads.send({
      threadId,
      mode: "auto",
      input: [{ type: "text", text, mentions: [] }],
    });
  }

  /**
   * Wakes the released worker of a closed ticket; returns its thread id, or
   * null when no worker was woken.
   * It runs before the ticket is claimed: while the ticket is still closed,
   * the events that the wake itself causes in bb cannot settle it. A worker
   * that can never run again is forgotten, so the claim that follows
   * queues the ticket for a new one.
   */
  private async wake(ticket: Ticket | undefined): Promise<string | null> {
    if (ticket === undefined || isOpen(ticket) || ticket.workerThreadId === null) {
      return null;
    }
    let revived: boolean;
    try {
      revived = await reviveWorker(this.bb, this.workspaces, ticket, ticket.workerThreadId);
    } catch (cause) {
      // The wake may have unarchived the worker before it failed.
      await this.releaseClosedTicket(ticket.id);
      if (cause instanceof WorkerCloneError) {
        // Not a passing failure: the same message would fail the same
        // way, so the user gets the reason, not a request to send again.
        throw cause;
      }
      throw new SupervisorError(
        `Could not wake the worker of ticket ${ticket.id}. Send the message again.`,
        { cause },
      );
    }
    if (!revived) {
      await this.store.loseWorker(ticket.workerThreadId, WORKER_DELETED_SUMMARY);
      return null;
    }
    return ticket.workerThreadId;
  }

  /** Sets the worker of a claimed ticket to work; a failed send puts the ticket back as it was. */
  private async deliver(applied: Extract<Claim, { kind: "deliver" }>, send: Send): Promise<void> {
    const { ticket, workerThreadId } = applied;
    try {
      // The claim already took the ticket's place among the workers; a
      // follow-up takes it past the limit, a retry only within it.
      await send(workerThreadId);
    } catch (cause) {
      await this.store.revertClaim(ticket.id, applied.undo);
      if (isThreadGone(cause)) {
        throw await this.workerGoneOnSend(ticket.id, workerThreadId, cause);
      }
      if (isRetryWaiting(cause)) {
        // bb's provider-retry plugin queued its own rerun of the failed
        // turn. The ticket stays as it was until bb starts that turn. The
        // command is named for the user: the orchestrator runs none.
        throw new SupervisorError(
          `bb already waits to run the failed turn of ticket ${ticket.id} again, and runs it by itself. The user can run it now with: bb provider-retry retry ${workerThreadId}`,
          { cause },
        );
      }
      throw new SupervisorError(`Could not reach the worker of ticket ${ticket.id}.`, { cause });
    }
  }

  /**
   * A closed ticket holds no agent process and no clone it does not
   * need: its worker, if it still has one, is released, and then its
   * clone is removed when nothing in it is unpushed. The ticket is read
   * now, never taken from an earlier snapshot, so a ticket the user
   * resumed meanwhile keeps its worker and its clone. Call it only inside
   * the ticket's lock: a resume makes the clone again under the same lock.
   */
  private async releaseClosedTicket(ticketId: string): Promise<void> {
    const ticket = this.store.ticket(ticketId);
    if (ticket === undefined || isOpen(ticket)) {
      return;
    }
    if (ticket.workerThreadId !== null) {
      await releaseWorker(this.bb, ticket.workerThreadId, ticket.id);
    }
    await this.workspaces.release(ticket);
  }

  /**
   * Whether an operation on the ticket runs or waits now, such as a
   * resume that wakes its worker before the ticket reopens.
   * `RelatedThreads` leaves the threads of such a ticket for a later look.
   */
  isBusy(ticketId: string): boolean {
    return this.lock.isHeld(ticketId);
  }

  /**
   * A send found the worker deleted. A ticket that waits on the user gets
   * no status lookup, so this may be the first sign of it. The tool error
   * already tells the orchestrator, so no notice is sent as well. The
   * supervisor drains the queue for the slot this frees.
   */
  private async workerGoneOnSend(
    ticketId: string,
    threadId: string,
    cause: unknown,
  ): Promise<SupervisorError> {
    const lost = await this.store.loseWorker(threadId, WORKER_DELETED_SUMMARY);
    // A closed ticket only forgets its worker; an open one fails as well.
    const failed = lost?.result === true ? ", so the ticket failed" : "";
    return new SupervisorError(
      `The worker of ticket ${ticketId} is gone${failed}. Ask again to restart it with a new worker.`,
      { cause },
    );
  }
}

export { WorkerControl };
