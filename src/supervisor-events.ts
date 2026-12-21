/**
 * Worker lifecycle event handlers, close/report orchestration, and idle-session
 * prompting extracted from `Supervisor` (`src/supervisor.ts`).
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  acceptFinishMessage,
  NOTE_CLOSED_ON_REQUEST,
  NOTE_TURN_FAILED,
  NOTE_WORKER_DELETED,
  TURN_FAILED_SUMMARY,
  WORKER_DELETED_SUMMARY,
} from "./constants.ts";
import { failureCauseOf } from "./failure-cause.ts";
import { withFields } from "./log.ts";
import type { Orchestrator } from "./orchestrator.ts";
import {
  type FinalWords,
  finishAcceptedTicket,
  releaseAndDrainWorkers,
  releaseClosedWorker,
  type SupervisorWorkerDeps,
} from "./supervisor-workers.ts";
import { type CloseResult, unfinishedForWorker } from "./ticket-format.ts";
import type { Ticket } from "./ticket-model.ts";
import { endsUnreported, isOpen, type Report } from "./ticket-transitions.ts";
import { endsQuietly, settledNote } from "./turn-notice.ts";

/** Asks the idle owning Super Agent thread whether it can archive itself now. */
function promptIdleOwner(
  bb: BbPluginApi,
  orchestrator: Orchestrator,
  closed: Ticket | undefined,
  note: string,
): void {
  if (closed === undefined) {
    return;
  }
  orchestrator.notifyIfIdle(closed, note).catch((cause: unknown) => {
    bb.log.error(withFields("idle request failed", { ticketId: closed.id, cause: String(cause) }));
  });
}

async function handleWorkerIdle(
  deps: SupervisorWorkerDeps,
  threadId: string,
  finalWords: FinalWords,
): Promise<void> {
  const seen = deps.store.openTicketByWorker(threadId);
  if (deps.control.isWaking(threadId) || seen === undefined) {
    return;
  }
  const mayWait = endsUnreported(seen);
  const settled = await deps.waiting.settleTurnEnd(
    { workerThreadId: threadId, ticketId: seen.id, mayWait },
    async () => {
      const words = typeof finalWords === "function" ? await finalWords() : finalWords;
      return mayWait
        ? deps.store.settleTurnSeen(seen, words)
        : deps.store.settleTurn(threadId, words);
    },
  );
  if (settled === undefined) {
    return;
  }
  if (settled.ticket.acceptPending && settled.ticket.stage === "ready") {
    await Promise.all([deps.drainQueue(), finishAcceptedTicket(deps, settled.ticket)]);
    return;
  }
  const notify = endsQuietly(settled.ticket)
    ? Promise.resolve()
    : deps.orchestrator.notify(settled.ticket, settledNote(settled.ticket, settled.reported));
  const unlink = isOpen(settled.ticket)
    ? Promise.resolve()
    : deps.linear.unlinkClosed(settled.ticket);
  await Promise.all([
    deps.drainQueue(),
    unlink,
    notify.then(() => releaseClosedWorker(deps, settled.ticket.id)),
  ]);
}

async function handleWorkerFailed(
  deps: SupervisorWorkerDeps,
  threadId: string,
  error: string | null,
): Promise<void> {
  const failedNow = await deps.store.failByWorker(threadId, error ?? TURN_FAILED_SUMMARY);
  if (failedNow === undefined) {
    return;
  }
  const cause = await failureCauseOf(deps.bb, threadId);
  const named = cause === undefined ? undefined : await deps.store.nameFailure(failedNow, cause);
  await Promise.all([
    deps.drainQueue(),
    deps.orchestrator.notify(named ?? failedNow, NOTE_TURN_FAILED),
  ]);
}

async function handleThreadDeleted(deps: SupervisorWorkerDeps, threadId: string): Promise<void> {
  await deps.orchestrator.onDeleted(threadId);
  const lost = await deps.store.loseWorker(threadId, WORKER_DELETED_SUMMARY);
  if (lost === undefined) {
    return;
  }
  await Promise.all([
    deps.drainQueue(),
    lost.result ? deps.orchestrator.notify(lost.ticket, NOTE_WORKER_DELETED) : Promise.resolve(),
  ]);
}

async function recordWorkerReportInStore(
  deps: SupervisorWorkerDeps,
  threadId: string,
  report: Report,
): Promise<Ticket | undefined> {
  const previous = deps.store.openTicketByWorker(threadId);
  if (previous === undefined) {
    return;
  }
  const recorded = await deps.store.recordReport(previous.id, {
    ...report,
    issues: deps.linear.enabled() ? report.issues : [],
  });
  if (recorded === undefined) {
    return;
  }
  const untracked = report.threads.filter((id) => !recorded.relatedThreads.includes(id));
  if (untracked.length > 0) {
    deps.bb.log.warn(
      withFields("related threads not tracked", { ticketId: recorded.id, threadId, untracked }),
    );
  }
  await deps.linear.syncReported(threadId, previous.issues, recorded.issues);
  return recorded;
}

async function acceptUnfinishedTicket(
  deps: SupervisorWorkerDeps,
  target: Ticket,
  text: string,
  runUnderDrain: (ticketId: string, operation: () => Promise<Ticket>) => Promise<Ticket>,
): Promise<CloseResult> {
  try {
    const ticket = await runUnderDrain(target.id, () => deps.control.accept(target.id, text));
    return { kind: "accepting", ticket };
  } catch (cause) {
    const now = deps.store.ticket(target.id);
    if (now !== undefined && !isOpen(now)) {
      return { kind: "closed", ticket: now };
    }
    throw cause;
  }
}

async function closeTicketWithLinear(
  deps: SupervisorWorkerDeps,
  target: Ticket,
  force: boolean,
  runUnderDrain: (ticketId: string, operation: () => Promise<Ticket>) => Promise<Ticket>,
): Promise<CloseResult> {
  if (target.stage === "ready" && !force) {
    const unfinished = await deps.linear.unfinishedIssues(target);
    if (unfinished.length > 0) {
      return acceptUnfinishedTicket(
        deps,
        target,
        acceptFinishMessage(unfinishedForWorker(unfinished)),
        runUnderDrain,
      );
    }
  }
  const closed = await deps.store.close(target.id);
  if (closed !== undefined) {
    await deps.linear.unlinkClosed(closed);
  }
  await releaseAndDrainWorkers(deps, target.id);
  promptIdleOwner(deps.bb, deps.orchestrator, closed, NOTE_CLOSED_ON_REQUEST);
  return { kind: "closed", ticket: deps.store.ticket(target.id) ?? closed ?? target };
}

export {
  closeTicketWithLinear,
  handleThreadDeleted,
  handleWorkerFailed,
  handleWorkerIdle,
  promptIdleOwner,
  recordWorkerReportInStore,
};
