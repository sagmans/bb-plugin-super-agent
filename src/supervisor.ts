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
import { WORKER_ARCHIVED_REASON } from "./constants.ts";
import type { LinearBridge } from "./linear-bridge.ts";
import { type CreateIssueDraft, LinearSync } from "./linear-sync.ts";
import type { Orchestrator } from "./orchestrator.ts";
import type { PermissionMode } from "./permission-modes.ts";
import type { ResolvedProject } from "./projects.ts";
import { RelatedThreads } from "./related-threads.ts";
import {
  closeTicketWithLinear,
  handleThreadDeleted,
  handleWorkerFailed,
  handleWorkerIdle,
  promptIdleOwner,
  recordWorkerReportInStore,
} from "./supervisor-events.ts";
import {
  type FinalWords,
  launchQueuedWorker,
  reconcileAllWorkers,
  reconcileWorkerThread,
  releaseAndDrainWorkers,
  type SupervisorWorkerDeps,
} from "./supervisor-workers.ts";
import type { CloseResult } from "./ticket-format.ts";
import type { Ticket } from "./ticket-model.ts";
import { requireTicket } from "./ticket-refs.ts";
import { isOpen, isSettling, type Report } from "./ticket-transitions.ts";
import { TicketWorkspaces } from "./ticket-workspaces.ts";
import type { TicketStore } from "./tickets.ts";
import { WaitingWorkers, type WaitTimings } from "./waiting-workers.ts";
import type { WorkerClones } from "./worker-clones.ts";
import { WorkerControl } from "./worker-control.ts";
import type { WorkerProfile } from "./worker-profile.ts";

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
        promptIdleOwner(bb, orchestrator, closed, WORKER_ARCHIVED_REASON);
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
  recordWorkerReport(threadId: string, report: Report): Promise<Ticket | undefined> {
    return recordWorkerReportInStore(this.workerDeps(), threadId, report);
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
  close(ticketRef: string, { force = false } = {}): Promise<CloseResult> {
    const target = requireTicket(this.store, ticketRef);
    return closeTicketWithLinear(this.workerDeps(), target, force, (id, operation) =>
      this.thenDrain(id, operation),
    );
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
  onWorkerIdle(threadId: string, finalWords: FinalWords): Promise<void> {
    return handleWorkerIdle(this.workerDeps(), threadId, finalWords);
  }

  /** A thread started a turn: a worker that waited for its threads has gone on. */
  onThreadActive(threadId: string): void {
    this.waiting.forget(threadId);
  }

  /** Marks a worker turn failed first in event order, then enriches it with the cause from bb. */
  onWorkerFailed(threadId: string, error: string | null): Promise<void> {
    return handleWorkerFailed(this.workerDeps(), threadId, error);
  }

  /** Handles deleted orchestrator or worker threads so a later follow-up starts a replacement. */
  onThreadDeleted(threadId: string): Promise<void> {
    return handleThreadDeleted(this.workerDeps(), threadId);
  }

  /** bb archived a thread; see `ArchivedWorkers.check`. */
  onWorkerArchived(threadId: string): Promise<void> {
    return this.archived.check(threadId);
  }

  /** Reconciles open tickets against bb after a reload or restart and drains the queue. */
  reconcile(): Promise<void> {
    return reconcileAllWorkers(this.workerDeps());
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

  private workerDeps(): SupervisorWorkerDeps {
    return {
      bb: this.bb,
      store: this.store,
      orchestrator: this.orchestrator,
      linear: this.linear,
      control: this.control,
      related: this.related,
      waiting: this.waiting,
      workerPermissionCeiling: () => this.settings.workerPermissionCeiling(),
      workerProfile: () => this.settings.workerProfile(),
      drainQueue: () => this.drainQueue(),
      onThreadDeleted: (threadId) => this.onThreadDeleted(threadId),
      onWorkerArchived: (threadId) => this.onWorkerArchived(threadId),
      onWorkerIdle: (threadId, finalWords) => this.onWorkerIdle(threadId, finalWords),
      onWorkerFailed: (threadId, error) => this.onWorkerFailed(threadId, error),
    };
  }

  private async lookAtWaitingWorker(threadId: string): Promise<void> {
    const ticket = this.store.openTicketByWorker(threadId);
    if (ticket === undefined || !isSettling(ticket)) {
      this.waiting.forget(threadId);
      return;
    }
    await this.reconcileWorker(threadId);
  }

  private releaseAndDrain(ticketId: string): Promise<void> {
    return releaseAndDrainWorkers(this.workerDeps(), ticketId);
  }

  private reconcileWorker(threadId: string): Promise<void> {
    return reconcileWorkerThread(this.workerDeps(), threadId);
  }

  private launch(ticket: Ticket): Promise<void> {
    return launchQueuedWorker(this.workerDeps(), ticket);
  }
}

export { Supervisor };
