/**
 * Worker launch, restart reconciliation, accepted-issue settlement, and idle
 * supervisor helpers extracted from `Supervisor` (`src/supervisor.ts`).
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isThreadGone, reasonOf } from "./bb-errors.ts";
import {
  NOTE_ACCEPT_HELD,
  NOTE_ACCEPTED,
  NOTE_LAUNCH_FAILED,
  THREAD_STATUS_FAILED,
  THREAD_STATUS_IDLE,
} from "./constants.ts";
import type { LinearSync } from "./linear-sync.ts";
import { withFields } from "./log.ts";
import type { Orchestrator } from "./orchestrator.ts";
import type { PermissionMode } from "./permission-modes.ts";
import type { RelatedThreads } from "./related-threads.ts";
import type { Ticket } from "./ticket-model.ts";
import { isSettling } from "./ticket-transitions.ts";
import type { TicketStore } from "./tickets.ts";
import type { WaitingWorkers } from "./waiting-workers.ts";
import type { WorkerControl } from "./worker-control.ts";
import type { WorkerProfile } from "./worker-profile.ts";
import { releaseWorker, startWorker, workerFinalWords } from "./workers.ts";

/**
 * A worker's last words for a turn with no report: the text of bb's turn
 * end, or a read of the thread for a turn end found by a reconcile.
 */
type FinalWords = string | null | (() => Promise<string | null>);

interface SupervisorWorkerDeps {
  bb: BbPluginApi;
  store: TicketStore;
  orchestrator: Orchestrator;
  linear: LinearSync;
  control: WorkerControl;
  related: RelatedThreads;
  waiting: WaitingWorkers;
  workerPermissionCeiling: () => PermissionMode;
  workerProfile: () => WorkerProfile;
  drainQueue: () => Promise<void>;
  onThreadDeleted: (threadId: string) => Promise<void>;
  onWorkerArchived: (threadId: string) => Promise<void>;
  onWorkerIdle: (threadId: string, finalWords: FinalWords) => Promise<void>;
  onWorkerFailed: (threadId: string, error: string | null) => Promise<void>;
}

/**
 * Releases a closed ticket's worker, then starts a non-blocking look at the
 * threads its worker named.
 */
async function releaseClosedWorker(deps: SupervisorWorkerDeps, ticketId: string): Promise<void> {
  await deps.control.releaseIfClosed(ticketId);
  deps.related.recheck().catch(() => undefined);
}

async function releaseAndDrainWorkers(deps: SupervisorWorkerDeps, ticketId: string): Promise<void> {
  await Promise.all([releaseClosedWorker(deps, ticketId), deps.drainQueue()]);
}

/** Finishes an accepted `ready` ticket once all of its Linear issues reach completion. */
async function finishAcceptedTicket(deps: SupervisorWorkerDeps, ticket: Ticket): Promise<void> {
  const unfinished = await deps.linear.unfinishedIssues(ticket);
  if (unfinished.length > 0) {
    const held = await deps.store.holdAccept(ticket, unfinished);
    if (held !== undefined) {
      await deps.orchestrator.notify(held, NOTE_ACCEPT_HELD);
    }
    return;
  }
  const closed = await deps.store.closeAccepted(ticket);
  if (closed === undefined) {
    return;
  }
  await Promise.all([
    deps.linear.unlinkClosed(closed),
    deps.orchestrator
      .notify(closed, NOTE_ACCEPTED)
      .then(() => releaseAndDrainWorkers(deps, closed.id)),
  ]);
}

/** Reconciles one tracked worker thread against BB's current thread state. */
async function reconcileWorkerThread(deps: SupervisorWorkerDeps, threadId: string): Promise<void> {
  try {
    const thread = await deps.bb.sdk.threads.get({ threadId });
    const ticket = deps.store.openTicketByWorker(threadId);
    const working = ticket !== undefined && isSettling(ticket);
    if (thread.deletedAt !== null) {
      await deps.onThreadDeleted(threadId);
    } else if (thread.archivedAt !== null) {
      await deps.onWorkerArchived(threadId);
    } else if (working && thread.status === THREAD_STATUS_IDLE) {
      await deps.onWorkerIdle(threadId, () => workerFinalWords(deps.bb, threadId));
    } else if (working && thread.status === THREAD_STATUS_FAILED) {
      await deps.onWorkerFailed(threadId, null);
    }
  } catch (cause) {
    if (isThreadGone(cause)) {
      await deps.onThreadDeleted(threadId);
      return;
    }
    deps.bb.log.warn(withFields("worker reconcile failed", { threadId, cause: String(cause) }));
  }
}

/** Starts a queued ticket's workspace and worker thread, releasing on cancellation or failure. */
async function launchQueuedWorker(deps: SupervisorWorkerDeps, ticket: Ticket): Promise<void> {
  const ceiling = deps.workerPermissionCeiling();
  try {
    const profile = deps.workerProfile();
    const environment = await deps.control.prepareWorkspace(ticket);
    const thread = await startWorker(deps.bb, ticket, { ceiling, profile, environment });
    const attached = await deps.store.attachWorker(ticket, thread.id);
    deps.bb.log.info(
      withFields(attached === undefined ? "worker discarded" : "worker launched", {
        ticketId: ticket.id,
        threadId: thread.id,
        projectId: ticket.projectId,
        ...profile,
      }),
    );
    if (attached === undefined) {
      await releaseWorker(deps.bb, thread.id, ticket.id);
      await deps.control.releaseIfClosed(ticket.id);
    } else {
      await deps.linear.bindLaunched(thread.id, attached.issues);
      await reconcileWorkerThread(deps, thread.id);
    }
  } catch (cause) {
    deps.bb.log.error(
      withFields("worker launch failed", {
        ticketId: ticket.id,
        projectId: ticket.projectId,
        ownClone: ticket.ownClone,
        ceiling,
        cause: String(cause),
      }),
    );
    const failed = await deps.store.failLaunch(ticket, reasonOf(cause));
    if (failed === undefined) {
      await deps.control.releaseIfClosed(ticket.id);
    } else {
      await deps.orchestrator.notify(failed, NOTE_LAUNCH_FAILED);
    }
  }
}

async function reconcileAllWorkers(deps: SupervisorWorkerDeps): Promise<void> {
  await deps.store.requeueUnstarted();
  const linked = deps.store.ticketsWithWorkers().flatMap((ticket) => ticket.workerThreadId ?? []);
  await Promise.all([
    ...linked.map((threadId) => reconcileWorkerThread(deps, threadId)),
    ...deps.store.unsettledAccepts().map((ticket) => finishAcceptedTicket(deps, ticket)),
  ]);
  await deps.drainQueue();
  await deps.related.recheck();
}

export {
  type FinalWords,
  finishAcceptedTicket,
  launchQueuedWorker,
  reconcileAllWorkers,
  reconcileWorkerThread,
  releaseAndDrainWorkers,
  releaseClosedWorker,
  type SupervisorWorkerDeps,
};
