/**
 * Low-level worker messaging, rerun inspection, wake, and cleanup helpers used
 * by `WorkerControl` (`src/worker-control.ts`).
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isThreadGone } from "./bb-errors.ts";
import {
  RERUN_QUEUED,
  RETRY_REASON,
  THREAD_STATUS_FAILED,
  WORKER_DELETED_SUMMARY,
} from "./constants.ts";
import { withFields } from "./log.ts";
import { SupervisorError } from "./supervisor-error.ts";
import type { Ticket } from "./ticket-model.ts";
import { isOpen } from "./ticket-transitions.ts";
import type { TicketWorkspaces } from "./ticket-workspaces.ts";
import type { TicketStore } from "./tickets.ts";
import { WorkerCloneError } from "./worker-clone-error.ts";
import { releaseWorker, reviveWorker } from "./workers.ts";

/** Sends a plain user or retry prompt directly to a claimed worker thread. */
function sendWorkerText(bb: BbPluginApi, threadId: string, text: string): Promise<unknown> {
  return bb.sdk.threads.send({
    threadId,
    mode: "auto",
    input: [{ type: "text", text, mentions: [] }],
  });
}

/** Triggers a native rerun of a worker's failed turn and logs if BB queues it. */
async function rerunWorkerTurn(bb: BbPluginApi, threadId: string, ticketId: string): Promise<void> {
  const rerun = await bb.sdk.threads.retry({ threadId, reason: RETRY_REASON });
  if (rerun.delivery === RERUN_QUEUED) {
    bb.log.warn(
      withFields("worker rerun waits in bb's queue", {
        ticketId,
        threadId,
        waitingOn: rerun.waitingOn.kind,
      }),
    );
  }
}

/**
 * Checks whether the worker's last turn failed in BB, forgetting the worker
 * from the ticket store when BB reports it deleted or gone.
 */
async function didWorkerTurnFail(
  bb: BbPluginApi,
  store: TicketStore,
  threadId: string,
  ticketId: string,
): Promise<boolean> {
  try {
    const thread = await bb.sdk.threads.get({ threadId });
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
  await store.loseWorker(threadId, WORKER_DELETED_SUMMARY);
  return false;
}

/** Releases the worker and workspace clone of a closed ticket inside the ticket lock. */
async function releaseTicketResources(
  bb: BbPluginApi,
  store: TicketStore,
  workspaces: TicketWorkspaces,
  ticketId: string,
): Promise<void> {
  const ticket = store.ticket(ticketId);
  if (ticket === undefined || isOpen(ticket)) {
    return;
  }
  if (ticket.workerThreadId !== null) {
    await releaseWorker(bb, ticket.workerThreadId, ticket.id);
  }
  await workspaces.release(ticket);
}

/** Wakes a released worker of a closed ticket, returning its thread id or null when gone. */
async function wakeReleasedWorker(
  bb: BbPluginApi,
  store: TicketStore,
  workspaces: TicketWorkspaces,
  ticket: Ticket | undefined,
): Promise<string | null> {
  if (ticket === undefined || isOpen(ticket) || ticket.workerThreadId === null) {
    return null;
  }
  let revived: boolean;
  try {
    revived = await reviveWorker(bb, workspaces, ticket, ticket.workerThreadId);
  } catch (cause) {
    await releaseTicketResources(bb, store, workspaces, ticket.id);
    if (cause instanceof WorkerCloneError) {
      throw cause;
    }
    throw new SupervisorError(
      `Could not wake the worker of ticket ${ticket.id}. Send the message again.`,
      { cause },
    );
  }
  if (!revived) {
    await store.loseWorker(ticket.workerThreadId, WORKER_DELETED_SUMMARY);
    return null;
  }
  return ticket.workerThreadId;
}

/** Records worker deletion discovered on send and builds the orchestrator refusal error. */
async function workerGoneError(
  store: TicketStore,
  ticketId: string,
  threadId: string,
  cause: unknown,
): Promise<SupervisorError> {
  const lost = await store.loseWorker(threadId, WORKER_DELETED_SUMMARY);
  const failed = lost?.result === true ? ", so the ticket failed" : "";
  return new SupervisorError(
    `The worker of ticket ${ticketId} is gone${failed}. Ask again to restart it with a new worker.`,
    { cause },
  );
}

export {
  didWorkerTurnFail,
  releaseTicketResources,
  rerunWorkerTurn,
  sendWorkerText,
  wakeReleasedWorker,
  workerGoneError,
};
