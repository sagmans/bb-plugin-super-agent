/**
 * A Super Agent thread archives itself when its last ticket closes. The
 * plugin only asks: the close of a thread's last open ticket sends that
 * thread a request to check whether it is finished, and the thread
 * decides. Recovery and ownership steps live in
 * `scripts/smoke-self-archive-recovery.ts`.
 */
import assert from "node:assert/strict";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import {
  NOTE_ACCEPTED,
  NOTE_CLOSED_ON_REQUEST,
  NOTE_COMPLETED,
  SESSION_IDLE_PROMPT,
  WORKER_ARCHIVED_REASON,
} from "../src/constants.ts";
import {
  ARCHIVED_LONG_AGO,
  disposeRaces,
  endTurn,
  ORCHESTRATOR_ID,
  SPARE_SLOTS,
  startRace,
  workerId,
} from "./smoke-race-host.ts";
import { messagesSentTo, threadCalls } from "./smoke-race-queries.ts";
import {
  ARCHIVE,
  isArchived,
  oneIdleRequest,
  staysSilent,
  userCloses,
} from "./smoke-self-archive-helpers.ts";
import { SELF_ARCHIVE_RECOVERY_STEPS } from "./smoke-self-archive-recovery.ts";
import {
  FIRST_TICKET_ID,
  runSteps,
  SECOND_TICKET_ID,
  type Step,
  waitUntil,
} from "./smoke-support.ts";
import {
  ANSWER,
  closeByUser,
  DONE,
  IN_REVIEW,
  READY_TO_REVIEW,
  readyTicket,
  reportAndEndTurn,
} from "./smoke-ticket-steps.ts";

const ISSUE = "ASG-701";
const TRACKING_ON = { linearTracking: true };
const QUESTION = "Which port?";

async function eachUserCloseOfTheLastTicketAsksTheThread(): Promise<void> {
  const stop = await startRace({ maxWorkers: SPARE_SLOTS });
  await stop.dispatch("a");
  await userCloses(stop, FIRST_TICKET_ID);
  const stopped = await oneIdleRequest(stop, "Stop of the last ticket");
  assert.ok(stopped.includes(NOTE_CLOSED_ON_REQUEST), "the request does not say why");
  assert.ok(
    stopped.split("\n")[0]?.includes(SESSION_IDLE_PROMPT),
    "the request is not on the plugin's own first line",
  );

  const accept = await readyTicket(ISSUE, {});
  await userCloses(accept, FIRST_TICKET_ID);
  await oneIdleRequest(accept, "Accept of the last ticket");

  const closeAnyway = await readyTicket(ISSUE, TRACKING_ON);
  closeAnyway.linearCalls.states.set(ISSUE, IN_REVIEW);
  await userCloses(closeAnyway, FIRST_TICKET_ID, true);
  await oneIdleRequest(closeAnyway, "Close anyway of the last ticket");

  let archivedAt: number | null = null;
  const workerArchived = await startRace({
    maxWorkers: SPARE_SLOTS,
    workerArchivedAt: () => archivedAt,
  });
  await workerArchived.dispatch("a");
  archivedAt = ARCHIVED_LONG_AGO;
  await workerArchived.harness.emitThreadEvent("thread.archived", {
    thread: makeThreadResponse({ id: workerId(1) }),
  });
  const viaWorker = await oneIdleRequest(workerArchived, "an archived worker thread");
  assert.ok(viaWorker.includes(WORKER_ARCHIVED_REASON), "the request does not say why");

  for (const race of [stop, accept, closeAnyway, workerArchived]) {
    assert.equal(
      threadCalls(race.harness, ARCHIVE, ORCHESTRATOR_ID),
      0,
      "the plugin archived the thread without the thread's own decision",
    );
    // biome-ignore lint/performance/noAwaitInLoops: independent hosts, read one by one for a readable failure.
    assert.equal(await isArchived(race), false, "the thread left the Active list by itself");
  }
}

async function closeWithAnotherTicketOpenStaysSilent(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS });
  await race.dispatch("a");
  await race.dispatch("b");
  const before = messagesSentTo(race.harness, ORCHESTRATOR_ID).length;
  await userCloses(race, FIRST_TICKET_ID);
  await staysSilent(race, before, "the user's own close took attention while a ticket was open");
  await userCloses(race, SECOND_TICKET_ID);
  await oneIdleRequest(race, "the last close");
}

/**
 * The request is decided when it is sent, not when the ticket closed: the
 * thread runs a turn at the close, and it dispatches again before the
 * turn ends, so it is needed and must hear nothing.
 */
async function ticketOpenedBeforeDeliveryCancelsTheRequest(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS });
  await race.dispatch("a");
  await race.harness.emitThreadEvent("thread.active", {
    thread: makeThreadResponse({ id: ORCHESTRATOR_ID }),
  });
  const before = messagesSentTo(race.harness, ORCHESTRATOR_ID).length;
  await userCloses(race, FIRST_TICKET_ID);
  await race.dispatch("b");
  await endTurn(race.harness, ORCHESTRATOR_ID);
  await staysSilent(race, before, "a thread with a new open ticket was told about the old close");
}

async function closesWithTheirOwnNoticeCarryTheRequest(): Promise<void> {
  const completed = await startRace({ maxWorkers: SPARE_SLOTS });
  await completed.dispatch("a");
  await completed.dispatch("b");
  await reportAndEndTurn(completed, { state: "ready", summary: ANSWER });
  assert.equal(idleRequests(completed).length, 0, "asked while another ticket was open");
  await reportAndEndTurn(completed, { state: "ready", summary: ANSWER }, workerId(2));
  const selfClosed = await oneIdleRequest(completed, "a self-closed last ticket");
  assert.ok(selfClosed.includes(NOTE_COMPLETED), "the result notice lost its own note");

  const accepted = await readyTicket(ISSUE, TRACKING_ON);
  accepted.linearCalls.states.set(ISSUE, IN_REVIEW);
  assert.equal((await closeByUser(accepted)).accepted, true, "the open issue did not hold it");
  assert.equal(idleRequests(accepted).length, 0, "asked while the accepted ticket was open");
  accepted.linearCalls.states.set(ISSUE, DONE);
  await reportAndEndTurn(accepted, READY_TO_REVIEW);
  const afterAccept = await oneIdleRequest(accepted, "an accepted last ticket");
  assert.ok(afterAccept.includes(NOTE_ACCEPTED), "the accepted notice lost its own note");
}

/** Notices a Super Agent thread got that ask it to check whether it is finished. */
function idleRequests(race: RaceLike) {
  return messagesSentTo(race.harness, ORCHESTRATOR_ID).filter((text) =>
    text.includes(SESSION_IDLE_PROMPT),
  );
}

type RaceLike = Parameters<typeof oneIdleRequest>[0];

/**
 * A question waits for the thread's turn to end, and the user closes that
 * ticket meanwhile. The close is silent while another ticket is open, but
 * it must not take the waiting question with it.
 */
async function userClosePreservesQueuedNotice(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS });
  await race.dispatch("a");
  await race.dispatch("b");
  await race.harness.emitThreadEvent("thread.active", {
    thread: makeThreadResponse({ id: ORCHESTRATOR_ID }),
  });
  const before = messagesSentTo(race.harness, ORCHESTRATOR_ID).length;
  await reportAndEndTurn(race, { state: "question", summary: ANSWER, question: QUESTION });
  await userCloses(race, FIRST_TICKET_ID);
  await endTurn(race.harness, ORCHESTRATOR_ID);
  await waitUntil(
    () => messagesSentTo(race.harness, ORCHESTRATOR_ID).length > before,
    "the notice that waited",
  );
  const heard = messagesSentTo(race.harness, ORCHESTRATOR_ID).slice(before);
  assert.equal(heard.length, 1, "the waiting notice was sent more than once");
  assert.ok(heard[0]?.includes(FIRST_TICKET_ID), "the notice is not about the closed ticket");
  assert.equal(idleRequests(race).length, 0, "asked while another ticket was open");
}

/** Pins the README's promise that `inbox-only` spends no chat turn, also for this request. */
async function quietModesSpendNoTurnAndImmediateModeAsks(): Promise<void> {
  const quiet = await startRace({
    maxWorkers: SPARE_SLOTS,
    settings: { orchestratorNoticeMode: "inbox-only" },
  });
  await quiet.dispatch("a");
  await userCloses(quiet, FIRST_TICKET_ID);
  await staysSilent(quiet, 0, "inbox-only sent a turn");

  const immediate = await startRace({
    maxWorkers: SPARE_SLOTS,
    settings: { orchestratorNoticeMode: "immediate" },
  });
  await immediate.dispatch("a");
  await immediate.dispatch("b");
  await userCloses(immediate, FIRST_TICKET_ID);
  await staysSilent(immediate, 0, "immediate mode told of a close with a ticket open");
  await userCloses(immediate, SECOND_TICKET_ID);
  await oneIdleRequest(immediate, "the last close in immediate mode");
}

const STEPS: readonly Step[] = [
  ["each user close of the last ticket asks the thread", eachUserCloseOfTheLastTicketAsksTheThread],
  ["a close with another ticket open stays silent", closeWithAnotherTicketOpenStaysSilent],
  [
    "a ticket opened before delivery cancels the request",
    ticketOpenedBeforeDeliveryCancelsTheRequest,
  ],
  ["closes with their own notice carry the request", closesWithTheirOwnNoticeCarryTheRequest],
  ["a user close keeps a notice that waits", userClosePreservesQueuedNotice],
  [
    "inbox-only mode spends no turn, and immediate mode asks",
    quietModesSpendNoTurnAndImmediateModeAsks,
  ],
  ...SELF_ARCHIVE_RECOVERY_STEPS,
];

function runSelfArchive(): Promise<void> {
  return runSteps("self-archive", STEPS, disposeRaces);
}

export { runSelfArchive };
