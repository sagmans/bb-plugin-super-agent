/**
 * Messages, wakes and releases the worker of a ticket. Kept apart from the
 * supervisor because these operations share one rule that the rest of the
 * ticket flow does not need: for each ticket, only one of them runs at a
 * time. bb applies archive, stop, unarchive and send as separate calls, so
 * without that rule the release of a ticket that just closed could land
 * after the user's next message and stop the worker it resumed.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isThreadGone } from "./bb-errors.ts";
import { WORKER_DELETED_SUMMARY } from "./constants.ts";
import { KeyedLock } from "./keyed-lock.ts";
import { LockTimeoutError } from "./lock-timeout-error.ts";
import { withFields } from "./log.ts";
import { SupervisorError } from "./supervisor-error.ts";
import type { Ticket } from "./ticket-model.ts";
import { type FollowUp, isOpen } from "./ticket-transitions.ts";
import type { TicketStore } from "./tickets.ts";
import { releaseWorker, reviveWorker } from "./workers.ts";

/**
 * The per-ticket worker operations. It changes tickets only through the
 * store and never notifies or drains the queue: a failure here reaches the
 * orchestrator as the error of the tool call that asked for it, and the
 * supervisor, which owns notices and worker slots, drains after each call.
 */
class WorkerControl {
  private readonly bb: BbPluginApi;
  private readonly store: TicketStore;
  /** One lock per ticket id; see the file comment. */
  private readonly lock: KeyedLock;
  /** Woken workers whose message is not sent yet; see `isWaking`. */
  private readonly waking = new Set<string>();

  /** `lockWaitMs`: how long one operation of a ticket waits for the one before it. */
  constructor(bb: BbPluginApi, store: TicketStore, lockWaitMs: number) {
    this.bb = bb;
    this.store = store;
    this.lock = new KeyedLock(lockWaitMs);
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
   * Releases the worker of a ticket if the ticket is closed, for callers
   * outside the ticket's lock. A release that cannot get the lock in time
   * is logged and skipped: the ticket is closed either way, and the
   * callers still have a queue to drain. Any other error is a defect and
   * propagates.
   */
  async releaseIfClosed(ticketId: string): Promise<void> {
    try {
      await this.lock.run(ticketId, () => this.releaseClosedWorker(ticketId));
    } catch (cause) {
      if (!(cause instanceof LockTimeoutError)) {
        throw cause;
      }
      this.bb.log.error(
        withFields("worker release skipped: a closed ticket may still hold a running worker", {
          ticketId,
          cause: String(cause),
        }),
      );
    }
  }

  /** Runs one worker operation of a ticket at a time; a wait that is too long is a refusal. */
  private async exclusive<T>(ticketId: string, task: () => Promise<T>): Promise<T> {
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
      return await this.claimAndSend(ticketId, text);
    } finally {
      if (woken !== null) {
        this.waking.delete(woken);
      }
      // A follow-up can leave a closed ticket with a running worker: a
      // close that ran during the send was answered by a message that woke
      // the worker again, and an undone resume has already unarchived it.
      await this.releaseClosedWorker(ticketId);
    }
  }

  /** Claims the ticket for the user's message and sends it to the worker the claim names. */
  private async claimAndSend(ticketId: string, text: string): Promise<Ticket> {
    const applied = await this.store.followUp(ticketId, text);
    switch (applied.kind) {
      case "missing":
        throw new SupervisorError(`No ticket ${ticketId}.`);
      case "starting":
        throw new SupervisorError(
          `Ticket ${ticketId} is starting its worker. Send the message again in a moment.`,
        );
      case "queued":
        return applied.ticket;
      default:
        break;
    }
    await this.deliver(applied, text);
    return applied.ticket;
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
      revived = await reviveWorker(this.bb, ticket.workerThreadId, ticket.id);
    } catch (cause) {
      // The wake may have unarchived the worker before it failed.
      await this.releaseClosedWorker(ticket.id);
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

  /** Sends a claimed follow-up to its worker; a failed send puts the ticket back as it was. */
  private async deliver(
    applied: Extract<FollowUp, { kind: "deliver" }>,
    text: string,
  ): Promise<void> {
    const { ticket, workerThreadId } = applied;
    try {
      // A person's message is never held back by the worker limit: the
      // store's follow-up claim marks the ticket working without a slot check.
      await this.bb.sdk.threads.send({
        threadId: workerThreadId,
        mode: "auto",
        input: [{ type: "text", text, mentions: [] }],
      });
    } catch (cause) {
      await this.store.revertFollowUp(ticket.id, applied.undo);
      if (isThreadGone(cause)) {
        throw await this.workerGoneOnSend(ticket.id, workerThreadId, cause);
      }
      throw new SupervisorError(`Could not deliver the message to ticket ${ticket.id}.`, { cause });
    }
  }

  /**
   * A closed ticket holds no agent process: its worker, if it still has
   * one, is released. The ticket is read now, never taken from an earlier
   * snapshot, so a ticket the user resumed meanwhile keeps its worker.
   * Call it only inside the ticket's lock.
   */
  private async releaseClosedWorker(ticketId: string): Promise<void> {
    const ticket = this.store.ticket(ticketId);
    if (ticket !== undefined && !isOpen(ticket) && ticket.workerThreadId !== null) {
      await releaseWorker(this.bb, ticket.workerThreadId, ticket.id);
    }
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
      `The worker of ticket ${ticketId} is gone${failed}. Send the message again to restart it with a new worker.`,
      { cause },
    );
  }
}

export { WorkerControl };
