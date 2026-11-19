/**
 * The supervisor connects tickets to bb threads. It owns the one rule that
 * keeps the orchestrator free: nothing here ever waits for a worker.
 * Dispatch spawns (or queues) and returns at once; worker results come back
 * later through thread lifecycle events and are posted to the orchestrator
 * as short notices. Every stage change goes through a named store
 * transition, so this file decides what happens next, never how a ticket
 * changes.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { ArchivedWorkers } from "./archived-workers.ts";
import { isThreadGone, reasonOf } from "./bb-errors.ts";
import {
  NOTE_LAUNCH_FAILED,
  NOTE_TURN_FAILED,
  NOTE_WORKER_DELETED,
  THREAD_STATUS_FAILED,
  THREAD_STATUS_IDLE,
  TURN_FAILED_SUMMARY,
  WORKER_DELETED_SUMMARY,
} from "./constants.ts";
import { failureCauseOf } from "./failure-cause.ts";
import { withFields } from "./log.ts";
import type { Orchestrator } from "./orchestrator.ts";
import type { PermissionMode } from "./permission-modes.ts";
import type { ResolvedProject } from "./projects.ts";
import { SupervisorError } from "./supervisor-error.ts";
import type { Ticket } from "./ticket-model.ts";
import { isSettling } from "./ticket-transitions.ts";
import type { TicketStore } from "./tickets.ts";
import { endsQuietly, settledNote } from "./turn-notice.ts";
import { WorkerControl } from "./worker-control.ts";
import type { WorkerProfile } from "./worker-profile.ts";
import { releaseWorker, startWorker } from "./workers.ts";

/** What the plugin entry decides for the supervisor. */
interface SupervisorSettings {
  /** Read on each drain, because the setting can change while the plugin runs. */
  maxWorkers: () => number;
  /** The most access a new worker may start with; read at each launch, for the same reason. */
  workerPermissionCeiling: () => PermissionMode;
  /** What a new worker runs on; read at each launch too, and it throws for a stored value that cannot be used. */
  workerProfile: () => WorkerProfile;
  /** See `WORKER_LOCK_WAIT_MS`; the smoke scenarios shorten it to reach the refusal. */
  workerLockWaitMs: number;
  /** See `ARCHIVE_UNDO_GRACE_MS`; the smoke scenarios shorten it, so a step need not wait for bb's real window. */
  archiveUndoGraceMs: number;
}

class Supervisor {
  private readonly bb: BbPluginApi;
  private readonly store: TicketStore;
  private readonly orchestrator: Orchestrator;
  private readonly maxWorkers: () => number;
  private readonly workerPermissionCeiling: () => PermissionMode;
  private readonly workerProfile: () => WorkerProfile;
  /** Messages and releases workers, one operation at a time for each ticket. */
  private readonly control: WorkerControl;
  /** Closes the ticket of a worker thread that the user archived. */
  private readonly archived: ArchivedWorkers;
  constructor(
    bb: BbPluginApi,
    store: TicketStore,
    orchestrator: Orchestrator,
    {
      maxWorkers,
      workerPermissionCeiling,
      workerProfile,
      workerLockWaitMs,
      archiveUndoGraceMs,
    }: SupervisorSettings,
  ) {
    this.bb = bb;
    this.store = store;
    this.orchestrator = orchestrator;
    this.maxWorkers = maxWorkers;
    this.workerPermissionCeiling = workerPermissionCeiling;
    this.workerProfile = workerProfile;
    this.control = new WorkerControl(bb, store, workerLockWaitMs);
    this.archived = new ArchivedWorkers(bb, store, this.control, {
      undoGraceMs: archiveUndoGraceMs,
      onClosed: (ticketId) => this.releaseAndDrain(ticketId),
    });
  }

  /** Drops what still waits to run later; the plugin entry calls it when bb unloads the plugin. */
  dispose(): void {
    this.archived.dispose();
  }

  /** Records a ticket and starts it now or queues it; never waits for the worker. */
  async dispatch(args: {
    title: string;
    request: string;
    note: string | null;
    project: ResolvedProject;
  }): Promise<Ticket> {
    const created = await this.store.createTicket({
      title: args.title,
      request: args.request,
      note: args.note,
      projectId: args.project.id,
      projectName: args.project.name,
      createdProject: args.project.created,
      // Parallel tickets on one repository must not share a checkout.
      useWorktree: args.project.hasGitRemote,
    });
    await this.drainQueue();
    return this.store.ticket(created.id) ?? created;
  }

  /** Starts queued tickets while worker slots are free; safe to run from many callers at once. */
  async drainQueue(): Promise<void> {
    let next = await this.store.claimNextQueued(this.maxWorkers());
    while (next !== undefined) {
      // biome-ignore lint/performance/noAwaitInLoops: one launch at a time keeps spawn load bounded; the claim, not this order, enforces the limit.
      await this.launch(next);
      next = await this.store.claimNextQueued(this.maxWorkers());
    }
  }

  /**
   * Delivers a user follow-up to the ticket's worker, or restarts a ticket
   * that has none. A closed ticket resumes with its own worker, so the work
   * continues with the context it already has.
   */
  message(ticketId: string, text: string): Promise<Ticket> {
    return this.thenDrain(ticketId, () => this.control.followUp(ticketId, text));
  }

  /**
   * Tries a failed or blocked ticket again, when the user asks for it.
   * The plugin never retries a ticket by itself: a worker that failed
   * once may fail again, and each try costs a worker slot. bb can still
   * run a failed turn again on its own (its provider-retry plugin); the
   * ticket then follows the worker back to work.
   */
  retry(ticketId: string): Promise<Ticket> {
    return this.thenDrain(ticketId, () => this.control.retry(ticketId, this.maxWorkers));
  }

  /** Runs one worker operation of a ticket, then starts whatever it queued or made room for. */
  private async thenDrain(ticketId: string, operation: () => Promise<Ticket>): Promise<Ticket> {
    let ticket: Ticket;
    try {
      ticket = await operation();
    } finally {
      // Runs outside the ticket's lock, because a launch settles through the same lock.
      await this.drainQueue();
    }
    return this.store.ticket(ticketId) ?? ticket;
  }

  /** Closes a ticket and releases its worker runtime; the thread is kept for history. */
  async close(ticketId: string): Promise<Ticket> {
    const closed = await this.store.close(ticketId);
    const ticket = closed ?? this.store.ticket(ticketId);
    if (ticket === undefined) {
      throw new SupervisorError(`No ticket ${ticketId}.`);
    }
    await this.releaseAndDrain(ticketId);
    return ticket;
  }

  /** A worker ended its turn: settle the stage, free the slot immediately, and queue the notice. */
  async onWorkerIdle(threadId: string, lastAssistantText: string | null): Promise<void> {
    if (this.control.isWaking(threadId)) {
      return;
    }
    const settled = await this.store.settleTurn(threadId, lastAssistantText);
    if (settled === undefined) {
      return;
    }
    // Drain queued tickets immediately so slow notice retries never delay worker slots.
    // Releasing a self-closed worker runs after notice delivery so a quick resume stays hot.
    const notify = endsQuietly(settled.ticket)
      ? Promise.resolve()
      : this.orchestrator.notify(settled.ticket, settledNote(settled.ticket, settled.reported));
    await Promise.all([
      this.drainQueue(),
      notify.then(() => this.control.releaseIfClosed(settled.ticket.id)),
    ]);
  }

  /**
   * Releases the worker of a ticket that may have closed, and starts
   * queued tickets. The two run side by side: the slot is free as soon as
   * the stage is saved, and the release can wait for a message that still
   * holds the ticket's lock.
   */
  private async releaseAndDrain(ticketId: string): Promise<void> {
    await Promise.all([this.control.releaseIfClosed(ticketId), this.drainQueue()]);
  }

  /**
   * The ticket fails first, with bb's text, in the order in which bb sent
   * its events. A lookup before that would let a later event of the same
   * thread pass it, such as the start of a rerun, and the ticket of a
   * worker at work would then fail. The cause comes after, from the
   * thread (see `failureCauseOf`), and only for a ticket that nothing
   * changed in between. It replaces bb's text, which can be from an older
   * turn. Only the thread of a ticket that failed just now is read: bb
   * reports the failed turns of every thread, and the others are not the
   * plugin's to read.
   */
  async onWorkerFailed(threadId: string, error: string | null): Promise<void> {
    const failedNow = await this.store.failByWorker(threadId, error ?? TURN_FAILED_SUMMARY);
    if (failedNow === undefined) {
      return;
    }
    const cause = await failureCauseOf(this.bb, threadId);
    const named = cause === undefined ? undefined : await this.store.nameFailure(failedNow, cause);
    await Promise.all([
      this.drainQueue(),
      this.orchestrator.notify(named ?? failedNow, NOTE_TURN_FAILED),
    ]);
  }

  /**
   * A deleted orchestrator is replaced when the user opens the chat
   * again. A deleted worker's ticket fails (announced once) and drops the
   * worker, so the next follow-up starts a new one.
   */
  async onThreadDeleted(threadId: string): Promise<void> {
    await this.orchestrator.onDeleted(threadId);
    const lost = await this.store.loseWorker(threadId, WORKER_DELETED_SUMMARY);
    if (lost === undefined) {
      return;
    }
    await Promise.all([
      this.drainQueue(),
      lost.result ? this.orchestrator.notify(lost.ticket, NOTE_WORKER_DELETED) : Promise.resolve(),
    ]);
  }

  /** bb archived a thread; see `ArchivedWorkers.check`. */
  onWorkerArchived(threadId: string): Promise<void> {
    return this.archived.check(threadId);
  }

  /**
   * Catches up on events missed while the plugin was not loaded (a restart
   * or an update): launches that never got a worker go back to the queue,
   * finished or broken workers settle, workers deleted meanwhile fail
   * their tickets, and the queue drains. Every open ticket with a worker is
   * checked, not only working ones, because a ticket that waits on the user
   * would otherwise keep a deleted worker forever.
   */
  async reconcile(): Promise<void> {
    await this.store.requeueUnstarted();
    const linked = this.store.ticketsWithWorkers().flatMap((ticket) => ticket.workerThreadId ?? []);
    await Promise.all(linked.map((threadId) => this.reconcileWorker(threadId)));
    await this.drainQueue();
  }

  /**
   * Settles a worker from its current snapshot, for events this supervisor
   * could not match: ones sent while the plugin was down, and ones sent
   * between spawn and `attachWorker`. A new thread is `pending` or
   * `starting` before its first turn, so `idle` means a turn has ended.
   * Only a working ticket settles or fails here, so a live event that
   * already settled the turn makes this a no-op, and a ticket that waits on
   * the user reacts only to its worker being deleted.
   */
  private async reconcileWorker(threadId: string): Promise<void> {
    try {
      const thread = await this.bb.sdk.threads.get({ threadId });
      const ticket = this.store.openTicketByWorker(threadId);
      const working = ticket !== undefined && isSettling(ticket);
      if (thread.deletedAt !== null) {
        await this.onThreadDeleted(threadId);
      } else if (thread.archivedAt !== null) {
        await this.onWorkerArchived(threadId);
      } else if (working && thread.status === THREAD_STATUS_IDLE) {
        await this.onWorkerIdle(threadId, await this.finalWords(threadId));
      } else if (working && thread.status === THREAD_STATUS_FAILED) {
        await this.onWorkerFailed(threadId, null);
      }
    } catch (cause) {
      if (isThreadGone(cause)) {
        // bb hides deleted threads from lookups, so a delete missed while
        // the plugin was down shows up only as this error.
        await this.onThreadDeleted(threadId);
        return;
      }
      // One unreadable worker must not stop the others from recovering.
      this.bb.log.warn(withFields("worker reconcile failed", { threadId, cause: String(cause) }));
    }
  }

  /** The worker's last message, so a missed turn end still shows the user what it said. */
  private async finalWords(threadId: string): Promise<string | null> {
    try {
      return (await this.bb.sdk.threads.output({ threadId })).output;
    } catch (cause) {
      // The stage still settles; only the summary falls back to a placeholder.
      this.bb.log.warn(
        withFields("worker output lookup failed", { threadId, cause: String(cause) }),
      );
      return null;
    }
  }

  /** Spawns the worker for a ticket that already holds a slot. */
  private async launch(ticket: Ticket): Promise<void> {
    const ceiling = this.workerPermissionCeiling();
    try {
      // Read inside the guard: a stored value that cannot be used fails
      // this ticket with a text that names the setting.
      const profile = this.workerProfile();
      const thread = await startWorker(this.bb, ticket, { ceiling, profile });
      const attached = await this.store.attachWorker(ticket, thread.id);
      this.bb.log.info(
        withFields(attached === undefined ? "worker discarded" : "worker launched", {
          ticketId: ticket.id,
          threadId: thread.id,
          projectId: ticket.projectId,
          ...profile,
        }),
      );
      if (attached === undefined) {
        // The ticket changed while the spawn ran: it closed, or it closed
        // and a new message started another launch. This worker belongs to
        // no ticket, so nothing may keep working in it.
        await releaseWorker(this.bb, thread.id, ticket.id);
      } else {
        // Events sent before the worker id was recorded matched no ticket.
        await this.reconcileWorker(thread.id);
      }
    } catch (cause) {
      this.bb.log.error(
        withFields("worker launch failed", {
          ticketId: ticket.id,
          projectId: ticket.projectId,
          useWorktree: ticket.useWorktree,
          ceiling,
          cause: String(cause),
        }),
      );
      // The cause's own words: `startWorker` words a start failure for the
      // user, and the notice already says that the launch failed.
      const failed = await this.store.failLaunch(ticket, reasonOf(cause));
      if (failed !== undefined) {
        await this.orchestrator.notify(failed, NOTE_LAUNCH_FAILED);
      }
    }
  }
}

export { Supervisor };
