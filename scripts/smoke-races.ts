/**
 * Concurrency races found in review. They prove the worker limit holds
 * under parallel calls, a closed ticket stays closed, no worker keeps
 * running for a closed ticket, and a resumed ticket keeps exactly one
 * worker, whichever call lands first.
 */

import assert from "node:assert/strict";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import {
  THREAD_MENTION_PREFIX,
  THREAD_QUEUED_TEXT,
  TOOL_DETAIL,
  TOOL_MESSAGE,
  TOOL_REPORT,
  TOOL_TICKETS,
} from "../src/constants.ts";
import {
  disposeRaces,
  endTurn,
  ONE_SLOT,
  ORCHESTRATOR_ID,
  type Race,
  SPARE_SLOTS,
  type Spawned,
  startRace,
  workerId,
} from "./smoke-race-host.ts";
import { openStages, orchestratorMessages, threadCalls } from "./smoke-race-queries.ts";
import {
  byName,
  FIRST_TICKET_ID,
  held,
  isToolError,
  pause,
  runSteps,
  SECOND_TICKET_ID,
  type Step,
  textOf,
  waitUntil,
} from "./smoke-support.ts";
import { ANSWER, DELIVERY, followUp, reportAndEndTurn } from "./smoke-ticket-steps.ts";

const SPAWN_FAILURE = "the host refused the workspace";
/** Short, so a message that waits on a busy ticket is refused within a test run. */
const SHORT_LOCK_WAIT_MS = 25;
/**
 * Real time in which every call that can run has run, and a message that
 * waits on a busy ticket has given up: several times `SHORT_LOCK_WAIT_MS`.
 */
const SETTLE_MS = 200;
/** What the user reads when a ticket is still busy with an earlier message. */
const BUSY_REFUSAL = "is busy with an earlier request";

/** How often a worker thread was archived, which is how the plugin releases it. */
function releases(race: Race, threadId: string): number {
  return threadCalls(race.harness, "threads.archive", threadId);
}

async function parallelDispatchesLaunchEachTicketOnce(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS });
  await Promise.all([race.dispatch("a"), race.dispatch("b")]);
  assert.deepEqual(
    race
      .workerSpawns()
      .map((args) => args.title ?? "")
      .sort(byName),
    [`${FIRST_TICKET_ID}: a`, `${SECOND_TICKET_ID}: b`],
  );
}

async function parallelDispatchesKeepTheLimit(): Promise<void> {
  const race = await startRace({ maxWorkers: ONE_SLOT });
  await Promise.all([race.dispatch("a"), race.dispatch("b"), race.dispatch("c")]);
  assert.equal(race.workerSpawns().length, 1);
  assert.deepEqual(Object.values(await openStages(race.harness)).sort(byName), [
    "queued",
    "queued",
    "working",
  ]);
}

/**
 * The user opens a worker from the dispatch confirmation, so the result
 * names the spawned thread, and a queued ticket says it has none yet.
 */
async function dispatchNamesTheWorkerThread(): Promise<void> {
  const race = await startRace({ maxWorkers: ONE_SLOT });
  const launched = textOf(await race.dispatch("a"));
  const queued = textOf(await race.dispatch("b"));
  const mention = `${THREAD_MENTION_PREFIX}${workerId(1)}`;
  assert.ok(launched.includes(mention), launched);
  assert.ok(queued.includes(THREAD_QUEUED_TEXT), queued);
  assert.ok(!queued.includes(THREAD_MENTION_PREFIX), queued);
  const listed = textOf(
    await race.harness.callAgentTool(TOOL_TICKETS, {}, { threadId: ORCHESTRATOR_ID }),
  );
  assert.ok(listed.includes(mention), listed);
  const detail = textOf(
    await race.harness.callAgentTool(
      TOOL_DETAIL,
      { ticketId: FIRST_TICKET_ID },
      { threadId: ORCHESTRATOR_ID },
    ),
  );
  assert.ok(detail.includes(`Worker thread: ${mention}`), detail);
}

/** A worker that never started must not be promised to the user as queued or coming. */
async function failedLaunchSaysNoWorkerStarted(): Promise<void> {
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    spawnWorker: () => Promise.reject(new Error(SPAWN_FAILURE)),
  });
  const failed = textOf(await race.dispatch("a"));
  assert.ok(failed.includes("no worker was started"), failed);
  assert.ok(!failed.includes(THREAD_QUEUED_TEXT), failed);
  assert.ok(!failed.includes(THREAD_MENTION_PREFIX), failed);
}

async function closeRacingTurnEndStaysClosed(): Promise<void> {
  const race = await startRace({ maxWorkers: ONE_SLOT });
  await race.dispatch("a");
  await Promise.all([
    race.harness.callRpc("ticket_close", { ticketId: FIRST_TICKET_ID }),
    race.harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: workerId(1) }),
      lastAssistantText: "done",
    }),
  ]);
  assert.deepEqual(await openStages(race.harness), {});
}

async function closeDuringSpawnReleasesTheWorker(): Promise<void> {
  const spawn = held<Spawned>();
  const race = await startRace({ maxWorkers: ONE_SLOT, spawnWorker: () => spawn.promise });
  const dispatching = race.dispatch("a");
  await waitUntil(() => race.workerSpawns().length === 1, "the worker spawn");
  await race.harness.callRpc("ticket_close", { ticketId: FIRST_TICKET_ID });
  spawn.finish({ id: workerId(1), status: "starting" });
  await dispatching;
  assert.ok(releases(race, workerId(1)) > 0, "the worker of a closed ticket kept running");
}

async function closeWaitsForTheSendInFlight(): Promise<void> {
  const send = held<unknown>();
  const race = await startRace({ maxWorkers: ONE_SLOT, sendToWorker: () => send.promise });
  await race.dispatch("a");
  await race.harness.callAgentTool(
    TOOL_REPORT,
    // A delivery keeps the ticket open for review, so the close below races an open ticket.
    { state: "ready", summary: "Draft done.", delivery: DELIVERY },
    { threadId: workerId(1) },
  );
  await endTurn(race.harness, workerId(1));
  const messaging = race.harness.callAgentTool(
    TOOL_MESSAGE,
    { ticketId: FIRST_TICKET_ID, text: "Also update the docs." },
    { threadId: ORCHESTRATOR_ID },
  );
  const workerSends = () =>
    (race.harness.sdk.callsTo("threads.send") as [{ threadId: string }][]).filter(
      ([args]) => args.threadId === workerId(1),
    ).length;
  await waitUntil(() => workerSends() === 1, "the follow-up send");
  // The close waits for the send that is in flight before it releases the
  // worker, so it cannot finish before the send does.
  const closing = race.harness.callRpc("ticket_close", { ticketId: FIRST_TICKET_ID });
  await waitUntil(
    async () => Object.keys(await openStages(race.harness)).length === 0,
    "the close",
  );
  // The ticket reads as closed before the release is due; the pause gives
  // a release that does not wait every chance to run.
  await pause(SETTLE_MS);
  assert.equal(releases(race, workerId(1)), 0, "the release ran while the send was in flight");
  send.finish({});
  const result = await messaging;
  await closing;
  assert.equal(isToolError(result), false, textOf(result));
  assert.ok(
    releases(race, workerId(1)) > 0,
    "the follow-up woke the worker of a closed ticket and nothing stopped it",
  );
}

/**
 * A ticket closes itself, and the user's next message arrives before the
 * plugin released the worker. The release must then leave the worker
 * alone: the message has already resumed the ticket.
 */
async function lateReleaseKeepsTheResumedWorker(): Promise<void> {
  const notice = held<unknown>();
  const race = await startRace({ maxWorkers: ONE_SLOT, sendToOrchestrator: () => notice.promise });
  await race.dispatch("a");
  await race.harness.callAgentTool(
    TOOL_REPORT,
    { state: "ready", summary: ANSWER },
    { threadId: workerId(1) },
  );
  const ending = endTurn(race.harness, workerId(1));
  await waitUntil(() => orchestratorMessages(race.harness).length === 1, "the notice");
  const resumed = await followUp(race, "And what is 43?");
  assert.equal(isToolError(resumed), false, textOf(resumed));
  notice.finish({});
  await ending;
  assert.equal(releases(race, workerId(1)), 0, "the late release stopped the resumed worker");
  assert.equal((await openStages(race.harness))[FIRST_TICKET_ID], "working");
}

/**
 * The user closes a ticket whose worker is still being spawned, then
 * writes to it again, which starts a second worker. `firstSpawn` answers
 * the spawn that is still open; `dispatching` ends when it has answered.
 */
async function resumedDuringSpawn(firstSpawn: Promise<Spawned>) {
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    spawnWorker: (_args, id) =>
      id === workerId(1) ? firstSpawn : Promise.resolve({ id, status: "starting" }),
  });
  const dispatching = race.dispatch("a");
  await waitUntil(() => race.workerSpawns().length === 1, "the first worker spawn");
  await race.harness.callRpc("ticket_close", { ticketId: FIRST_TICKET_ID });
  const resumed = await followUp(race, "Do it after all.");
  assert.equal(isToolError(resumed), false, textOf(resumed));
  assert.equal(race.workerSpawns().length, 2, "the resume did not start a new worker");
  return { race, dispatching };
}

/** When the first spawn returns, its worker must be released, not linked over the second one. */
async function closeAndResumeDuringSpawnKeepsOneWorker(): Promise<void> {
  const spawn = held<Spawned>();
  const { race, dispatching } = await resumedDuringSpawn(spawn.promise);
  spawn.finish({ id: workerId(1), status: "starting" });
  await dispatching;
  assert.ok(releases(race, workerId(1)) > 0, "the first worker kept running with no ticket");
  assert.equal(releases(race, workerId(2)), 0, "the ticket's own worker was released");
  const next = await followUp(race, "Use tabs.");
  assert.equal(isToolError(next), false, textOf(next));
  assert.equal(
    threadCalls(race.harness, "threads.send", workerId(2)),
    1,
    "the ticket is not linked to the worker that runs it",
  );
}

/**
 * When the first spawn fails instead, the failure belongs to a launch the
 * ticket no longer has: the ticket keeps working with its second worker,
 * and the user hears nothing.
 */
async function failedStaleSpawnKeepsTheResumedTicket(): Promise<void> {
  const spawn = held<Spawned>();
  const { race, dispatching } = await resumedDuringSpawn(
    spawn.promise.then(() => {
      throw new Error(SPAWN_FAILURE);
    }),
  );
  const notices = orchestratorMessages(race.harness).length;
  spawn.finish({ id: workerId(1), status: "starting" });
  await dispatching;
  assert.equal(
    (await openStages(race.harness))[FIRST_TICKET_ID],
    "working",
    "a launch the ticket no longer has failed the ticket",
  );
  assert.equal(
    orchestratorMessages(race.harness).length,
    notices,
    "a launch the ticket no longer has took the user's attention",
  );
}

/**
 * A message that waited too long for a busy ticket is refused. It must
 * stay in the way all the same: the message after it waits for the first
 * one too, and never runs beside the send that is still in flight.
 */
async function busyTicketRefusesEveryLaterMessage(): Promise<void> {
  const send = held<unknown>();
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    sendToWorker: () => send.promise,
    workerLockWaitMs: SHORT_LOCK_WAIT_MS,
  });
  await race.dispatch("a");
  await reportAndEndTurn(race, { state: "ready", summary: "Draft done.", delivery: DELIVERY });
  const sends = () => threadCalls(race.harness, "threads.send", workerId(1));
  const first = followUp(race, "Also update the docs.");
  await waitUntil(() => sends() === 1, "the first follow-up send");
  const second = await followUp(race, "And the changelog.");
  assert.equal(isToolError(second), true, "a message to a busy ticket was not refused");
  assert.ok(textOf(second).includes(BUSY_REFUSAL), textOf(second));
  const third = followUp(race, "And the tests.");
  await pause(SETTLE_MS);
  assert.equal(sends(), 1, "a later message ran beside the send in flight");
  send.finish({});
  assert.equal(isToolError(await third), true, "the third message was not refused");
  assert.equal(isToolError(await first), false, "the first message did not get through");
}

const RACES: Step[] = [
  ["parallel dispatches launch each ticket once", parallelDispatchesLaunchEachTicketOnce],
  ["parallel dispatches keep the worker limit", parallelDispatchesKeepTheLimit],
  ["dispatch names the worker thread or says it is queued", dispatchNamesTheWorkerThread],
  ["a failed launch says no worker was started", failedLaunchSaysNoWorkerStarted],
  ["a close racing a turn end stays closed", closeRacingTurnEndStaysClosed],
  ["a close during spawn releases the worker", closeDuringSpawnReleasesTheWorker],
  ["a close waits for the send in flight, then releases the worker", closeWaitsForTheSendInFlight],
  ["a late release keeps the worker of a resumed ticket", lateReleaseKeepsTheResumedWorker],
  [
    "a close and a resume during spawn keep exactly one worker",
    closeAndResumeDuringSpawnKeepsOneWorker,
  ],
  [
    "a stale spawn that fails leaves the resumed ticket working",
    failedStaleSpawnKeepsTheResumedTicket,
  ],
  ["a busy ticket refuses every later message", busyTicketRefusesEveryLaterMessage],
];

function runRaces(): Promise<void> {
  return runSteps("race", RACES, disposeRaces);
}

export { runRaces };
