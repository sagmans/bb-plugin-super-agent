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
  acceptFinishMessage,
  NOTE_ACCEPT_HELD,
  NOTE_ACCEPTED,
  NOTE_CLOSED_ON_REQUEST,
  NOTE_LAUNCH_FAILED,
  NOTE_TURN_FAILED,
  NOTE_WORKER_DELETED,
  THREAD_STATUS_FAILED,
  THREAD_STATUS_IDLE,
  TURN_FAILED_SUMMARY,
  WORKER_ARCHIVED_REASON,
  WORKER_DELETED_SUMMARY,
} from "./constants.ts";
import { failureCauseOf } from "./failure-cause.ts";
import type { LinearBridge } from "./linear-bridge.ts";
import { type CreateIssueDraft, LinearSync } from "./linear-sync.ts";
import { withFields } from "./log.ts";
import type { Orchestrator } from "./orchestrator.ts";
import type { PermissionMode } from "./permission-modes.ts";
import type { ResolvedProject } from "./projects.ts";
import { RelatedThreads } from "./related-threads.ts";
import { type CloseResult, unfinishedForWorker } from "./ticket-format.ts";
import type { Ticket } from "./ticket-model.ts";
import { requireTicket } from "./ticket-refs.ts";
import { endsUnreported, isOpen, isSettling, type Report } from "./ticket-transitions.ts";
import { TicketWorkspaces } from "./ticket-workspaces.ts";
import type { TicketStore } from "./tickets.ts";
import { endsQuietly, settledNote } from "./turn-notice.ts";
import { WaitingWorkers, type WaitTimings } from "./waiting-workers.ts";
import type { WorkerClones } from "./worker-clones.ts";
import { WorkerControl } from "./worker-control.ts";
import type { WorkerProfile } from "./worker-profile.ts";
import { releaseWorker, startWorker, workerFinalWords } from "./workers.ts";

/**
 * A worker's last words for a turn with no report: the text of bb's turn
 * end, or a read of the thread for a turn end found by a reconcile.
 */
type FinalWords = string | null | (() => Promise<string | null>);

/** What the plugin entry decides for the supervisor. */
interface SupervisorSettings {
  maxWorkers: () => number;
  workerPermissionCeiling: () => PermissionMode;
  workerProfile: () => WorkerProfile;
  linearTracking: () => boolean;
  linearBridge: LinearBridge;
  workerClones: WorkerClones;
  workerLockWaitMs: number;
  archiveUndoGraceMs: number;
  /** See `WaitingWorkers`. */
  waitingWorkers: WaitTimings;
}

class Supervisor {
  private readonly bb: BbPluginApi;
  private readonly store: TicketStore;
  private readonly orchestrator: Orchestrator;
  private readonly settings: SupervisorSettings;
  private readonly linear: LinearSync;
  private readonly control: WorkerControl;
  private readonly archived: ArchivedWorkers;
  private readonly related: RelatedThreads;
  private readonly waiting: WaitingWorkers;

  constructor(
    bb: BbPluginApi,
    store: TicketStore,
    orchestrator: Orchestrator,
    settings: SupervisorSettings,
  ) {
    this.bb = bb;
    this.store = store;
    this.orchestrator = orchestrator;
    this.settings = settings;
    this.linear = new LinearSync(settings.linearTracking, settings.linearBridge);
    const workspaces = new TicketWorkspaces(bb, settings.workerClones);
    // Read lazily: `waiting` is made below, and needs `control` first.
    this.control = new WorkerControl(bb, store, workspaces, {
      lockWaitMs: settings.workerLockWaitMs,
      isWaiting: (id) => this.waiting.isWaiting(id),
    });
    this.related = new RelatedThreads(bb, store, this.control);
    this.waiting = new WaitingWorkers(bb, settings.waitingWorkers, (threadId) =>
      this.lookAtWaitingWorker(threadId),
    );
    this.archived = new ArchivedWorkers(bb, store, this.control, {
      undoGraceMs: settings.archiveUndoGraceMs,
      onClosed: async (ticketId) => {
        const closed = this.store.ticket(ticketId);
        await this.linear.unlinkClosed(closed);
        await this.releaseAndDrain(ticketId);
        this.promptIdleOwner(closed, WORKER_ARCHIVED_REASON);
      },
    });
  }

  /** Drops what still waits to run later; the plugin entry calls it when bb unloads the plugin. */
  dispose(): void {
    this.archived.dispose();
    this.waiting.dispose();
  }

  /** Records a ticket (creating a Linear issue first when asked) and starts or queues it at once. */
  async dispatch(args: {
    title: string;
    request: string;
    note: string | null;
    project: ResolvedProject;
    orchestratorThreadId: string;
    issues?: readonly string[];
    createIssue?: CreateIssueDraft;
  }): Promise<Ticket> {
    const issues = await this.linear.prepareDispatchIssues(
      args.project.id,
      args.issues,
      args.createIssue,
    );
    const created = await this.store.createTicket({
      title: args.title,
      request: args.request,
      note: args.note,
      projectId: args.project.id,
      projectName: args.project.name,
      createdProject: args.project.created,
      // Parallel tickets on one repository must not share a checkout.
      ownClone: args.project.hasGitRemote,
      orchestratorThreadId: args.orchestratorThreadId,
      issues,
    });
    // The steps above take time, and the calling thread can archive itself
    // in it; a thread that owns an open ticket must stay active, also one
    // the user archived while its turn still ran.
    await this.orchestrator.reviveSession(args.orchestratorThreadId);
    await this.drainQueue();
    return this.store.ticket(created.id) ?? created;
  }

  /** Stores a worker report and incrementally binds any newly reported Linear issues. */
  async recordWorkerReport(threadId: string, report: Report): Promise<Ticket | undefined> {
    const previous = this.store.openTicketByWorker(threadId);
    if (previous === undefined) {
      return;
    }
    const recorded = await this.store.recordReport(previous.id, {
      ...report,
      issues: this.linear.enabled() ? report.issues : [],
    });
    if (recorded === undefined) {
      return;
    }
    const untracked = report.threads.filter((id) => !recorded.relatedThreads.includes(id));
    if (untracked.length > 0) {
      // Over the cap, or the worker's own thread: such a thread is never archived by the close.
      this.bb.log.warn(
        withFields("related threads not tracked", { ticketId: recorded.id, threadId, untracked }),
      );
    }
    await this.linear.syncReported(threadId, previous.issues, recorded.issues);
    return recorded;
  }

  /** Starts queued tickets while worker slots are free; safe to run from many callers at once. */
  async drainQueue(): Promise<void> {
    let next = await this.store.claimNextQueued(this.settings.maxWorkers());
    while (next !== undefined) {
      // biome-ignore lint/performance/noAwaitInLoops: one launch at a time keeps the load of thread starts and of clones (network, disk) bounded; the claim, not this order, enforces the limit.
      await this.launch(next);
      next = await this.store.claimNextQueued(this.settings.maxWorkers());
    }
  }

  /** Delivers a user follow-up to the ticket's worker (`T-n` or Linear issue id), resuming if closed. */
  async message(ticketRef: string, text: string): Promise<Ticket> {
    const target = requireTicket(this.store, ticketRef);
    const updated = await this.thenDrain(target.id, () => this.control.followUp(target.id, text));
    await this.linear.rebindResumed(target, updated);
    const owner = this.store.ownerThreadId(updated);
    if (owner !== null && !isOpen(target) && isOpen(updated)) {
      await this.orchestrator.reviveSession(owner);
    }
    return updated;
  }

  /** Tries a failed or blocked ticket (`T-n` or Linear issue id) again when the user asks. */
  retry(ticketRef: string): Promise<Ticket> {
    const target = requireTicket(this.store, ticketRef);
    return this.thenDrain(target.id, () => this.control.retry(target.id, this.settings.maxWorkers));
  }

  /**
   * Closes a ticket, unlinks BB thread work without moving Linear status,
   * and releases its worker. Closing a `ready` ticket accepts its result:
   * when a linked Linear issue is not finished, the ticket stays open and
   * its worker is asked to finish the issues first (see `finishAccepted`).
   * Closing any other stage stops work the user no longer wants, which
   * finishes no issue. `force` is the user's choice to close a result
   * whose issues should stay as they are, so it skips the Linear check.
   * The close of a thread's last open ticket also asks that thread to
   * check whether it is finished (see `promptIdleOwner`).
   */
  async close(ticketRef: string, { force = false } = {}): Promise<CloseResult> {
    const target = requireTicket(this.store, ticketRef);
    if (target.stage === "ready" && !force) {
      const unfinished = await this.linear.unfinishedIssues(target);
      if (unfinished.length > 0) {
        return this.acceptUnfinished(target, acceptFinishMessage(unfinishedForWorker(unfinished)));
      }
    }
    const closed = await this.store.close(target.id);
    if (closed !== undefined) {
      await this.linear.unlinkClosed(closed);
    }
    await this.releaseAndDrain(target.id);
    this.promptIdleOwner(closed, NOTE_CLOSED_ON_REQUEST);
    // Read again: when another close came first, `closed` is undefined and
    // `target` still shows the ticket open, which the caller would report.
    return { kind: "closed", ticket: this.store.ticket(target.id) ?? closed ?? target };
  }

  /**
   * Any thread ended its turn or failed: a related thread of a closed
   * ticket may be done now, and so may a thread a waiting worker started.
   */
  onThreadEnded(): Promise<void> {
    this.waiting.onThreadEnded();
    return this.related.recheck();
  }

  /**
   * A worker ended its turn: settle the stage, free the slot immediately,
   * and queue the notice. A turn with no report while the worker's tree
   * still runs is not a result: the ticket stays working (see
   * `WaitingWorkers`). A report is the worker's own word that it is done
   * with this turn, so it settles whatever still runs.
   */
  async onWorkerIdle(threadId: string, finalWords: FinalWords): Promise<void> {
    const seen = this.store.openTicketByWorker(threadId);
    if (this.control.isWaking(threadId) || seen === undefined) {
      return;
    }
    const mayWait = endsUnreported(seen);
    const settled = await this.waiting.settleTurnEnd(
      { workerThreadId: threadId, ticketId: seen.id, mayWait },
      async () => {
        const words = typeof finalWords === "function" ? await finalWords() : finalWords;
        // After a read of bb, only the ticket as this turn end saw it settles.
        return mayWait
          ? this.store.settleTurnSeen(seen, words)
          : this.store.settleTurn(threadId, words);
      },
    );
    if (settled === undefined) {
      return;
    }
    if (settled.ticket.acceptPending && settled.ticket.stage === "ready") {
      await Promise.all([this.drainQueue(), this.finishAccepted(settled.ticket)]);
      return;
    }
    const notify = endsQuietly(settled.ticket)
      ? Promise.resolve()
      : this.orchestrator.notify(settled.ticket, settledNote(settled.ticket, settled.reported));
    const unlink = isOpen(settled.ticket)
      ? Promise.resolve()
      : this.linear.unlinkClosed(settled.ticket);
    await Promise.all([
      this.drainQueue(),
      unlink,
      notify.then(() => this.releaseClosed(settled.ticket.id)),
    ]);
  }

  /** A thread started a turn: a worker that waited for its threads has gone on. */
  onThreadActive(threadId: string): void {
    this.waiting.forget(threadId);
  }

  /** Marks a worker turn failed first in event order, then enriches it with the cause from bb. */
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

  /** Handles deleted orchestrator or worker threads so a later follow-up starts a replacement. */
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

  /** Reconciles open tickets against bb after a reload or restart and drains the queue. */
  async reconcile(): Promise<void> {
    await this.store.requeueUnstarted();
    const linked = this.store.ticketsWithWorkers().flatMap((ticket) => ticket.workerThreadId ?? []);
    await Promise.all([
      ...linked.map((threadId) => this.reconcileWorker(threadId)),
      // A restart between an accepted turn's end and its Linear check
      // would leave the ticket waiting with no reason and no notice.
      ...this.store.unsettledAccepts().map((ticket) => this.finishAccepted(ticket)),
    ]);
    await this.drainQueue();
    // A related thread may have finished while the plugin was not loaded.
    // Last, so queued tickets never wait for its bb calls.
    await this.related.recheck();
  }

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

  /**
   * The worker of an accepted ticket came back `ready`. The ticket closes
   * when its Linear issues are finished now; otherwise it stays open with
   * the reason in view, and the user decides again. Either way the user
   * hears of it. A ticket that changed during the Linear check is left
   * to whatever changed it.
   */
  private async finishAccepted(ticket: Ticket): Promise<void> {
    const unfinished = await this.linear.unfinishedIssues(ticket);
    if (unfinished.length > 0) {
      const held = await this.store.holdAccept(ticket, unfinished);
      if (held !== undefined) {
        await this.orchestrator.notify(held, NOTE_ACCEPT_HELD);
      }
      return;
    }
    const closed = await this.store.closeAccepted(ticket);
    if (closed === undefined) {
      return;
    }
    await Promise.all([
      this.linear.unlinkClosed(closed),
      this.orchestrator.notify(closed, NOTE_ACCEPTED).then(() => this.releaseAndDrain(closed.id)),
    ]);
  }

  /**
   * Sends an accepted ticket back to its worker. The ticket may have
   * closed during the Linear check (its worker's own turn closed it), and
   * the claim is then refused; the user's wish holds, so that is reported
   * as closed, not as an error.
   */
  private async acceptUnfinished(target: Ticket, text: string): Promise<CloseResult> {
    try {
      const ticket = await this.thenDrain(target.id, () => this.control.accept(target.id, text));
      return { kind: "accepting", ticket };
    } catch (cause) {
      const now = this.store.ticket(target.id);
      if (now !== undefined && !isOpen(now)) {
        return { kind: "closed", ticket: now };
      }
      throw cause;
    }
  }

  /**
   * The user's own close sends no notice: they know what they did. But
   * when it was the last open ticket of its Super Agent thread, that
   * thread is asked to check whether it is finished and to archive
   * itself. Whether anything else is pending is a judgment, so the
   * thread makes it. The outbox owns the rule: it sends this notice only
   * when the thread has no open ticket at delivery, and adds the same
   * request to a close that sends its own notice (a self-closed or
   * accepted ticket). `closed` is undefined when another close won.
   */
  private promptIdleOwner(closed: Ticket | undefined, note: string): void {
    if (closed === undefined) {
      return;
    }
    // Not awaited: the user's click must not wait for a notice, which is
    // tried again for seconds when bb is slow. The outbox logs a failure.
    this.orchestrator.notifyIfIdle(closed, note).catch((cause: unknown) => {
      this.bb.log.error(
        withFields("idle request failed", { ticketId: closed.id, cause: String(cause) }),
      );
    });
  }

  /**
   * A waiting worker's look (see `WaitingWorkers`): its wait ends once its
   * ticket no longer waits on a turn of it, as after a close, a failure,
   * or the loss of the worker; otherwise the reconcile settles or holds.
   */
  private async lookAtWaitingWorker(threadId: string): Promise<void> {
    const ticket = this.store.openTicketByWorker(threadId);
    if (ticket === undefined || !isSettling(ticket)) {
      this.waiting.forget(threadId);
      return;
    }
    await this.reconcileWorker(threadId);
  }

  private async releaseAndDrain(ticketId: string): Promise<void> {
    await Promise.all([this.releaseClosed(ticketId), this.drainQueue()]);
  }

  /**
   * Releases a closed ticket's worker, then, outside the ticket's lock,
   * starts a look at the threads its worker named. The look is not
   * awaited: it makes bb calls for every waiting thread and never rejects.
   */
  private async releaseClosed(ticketId: string): Promise<void> {
    await this.control.releaseIfClosed(ticketId);
    // It never rejects; the catch only keeps the promise from floating.
    this.related.recheck().catch(() => undefined);
  }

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
        // Read only when the turn settles: a waiting worker is looked at often.
        await this.onWorkerIdle(threadId, () => workerFinalWords(this.bb, threadId));
      } else if (working && thread.status === THREAD_STATUS_FAILED) {
        await this.onWorkerFailed(threadId, null);
      }
    } catch (cause) {
      if (isThreadGone(cause)) {
        await this.onThreadDeleted(threadId);
        return;
      }
      this.bb.log.warn(withFields("worker reconcile failed", { threadId, cause: String(cause) }));
    }
  }

  private async launch(ticket: Ticket): Promise<void> {
    const ceiling = this.settings.workerPermissionCeiling();
    try {
      const profile = this.settings.workerProfile();
      const environment = await this.control.prepareWorkspace(ticket);
      const thread = await startWorker(this.bb, ticket, { ceiling, profile, environment });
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
        await releaseWorker(this.bb, thread.id, ticket.id);
        // The ticket may have closed during the start; its new clone then goes too.
        await this.control.releaseIfClosed(ticket.id);
      } else {
        await this.linear.bindLaunched(thread.id, attached.issues);
        await this.reconcileWorker(thread.id);
      }
    } catch (cause) {
      this.bb.log.error(
        withFields("worker launch failed", {
          ticketId: ticket.id,
          projectId: ticket.projectId,
          ownClone: ticket.ownClone,
          ceiling,
          cause: String(cause),
        }),
      );
      const failed = await this.store.failLaunch(ticket, reasonOf(cause));
      if (failed === undefined) {
        // The ticket closed during the start; what the start made of its clone goes too.
        await this.control.releaseIfClosed(ticket.id);
      } else {
        await this.orchestrator.notify(failed, NOTE_LAUNCH_FAILED);
      }
    }
  }
}

export { Supervisor };
