/**
 * A worker that ends a turn with no report while threads it started still
 * run (its review threads, say) is waiting for them, not done: its ticket
 * stays Working and the user hears nothing until the worker goes on, or
 * until those threads end and the worker stays idle past the grace. A
 * report still settles at once, whatever runs.
 */

import assert from "node:assert/strict";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { NOTE_NO_REPORT } from "../src/constants.ts";
import {
  disposeRaces,
  endTurn,
  type Race,
  RUNNING_STATUS,
  SPARE_SLOTS,
  startRace,
  TURN_ENDED_STATUS,
  workerId,
} from "./smoke-race-host.ts";
import { openStages, orchestratorMessages } from "./smoke-race-queries.ts";
import type { OtherThread } from "./smoke-race-threads.ts";
import { FIRST_TICKET_ID, pause, runSteps, type Step, waitUntil } from "./smoke-support.ts";
import { DELIVERY, reportAndEndTurn } from "./smoke-ticket-steps.ts";

/** A review thread the worker started as its child. */
const CHILD_REVIEW = "thr_wait_child_review";
/** A review thread whose lifecycle the worker owns, with no parent link. */
const OWNED_REVIEW = "thr_wait_owned_review";
/** Short in the smoke run; real bb waits a minute (see `WAITING_WORKER_GRACE_MS`). */
const GRACE_MS = 20;
/** Longer than the grace, so a look that would settle the ticket has run. */
const PAST_GRACE_MS = 60;
/** The wait limit in the steps that reach it; real bb allows two hours. */
const MAX_WAIT_MS = 150;
/** Longer than the wait limit. */
const PAST_MAX_WAIT_MS = 200;

/** The fake host's view of the worker and the threads it started; a step changes them. */
interface Waiting {
  race: Race;
  threads: Map<string, OtherThread>;
  worker: { status: string };
}

/** One ticket whose worker started a child and a lifecycle-owned review thread, both running. */
async function workerWithRunningReviews(maxWaitMs?: number): Promise<Waiting> {
  const worker = { status: RUNNING_STATUS };
  const threads = new Map<string, OtherThread>([
    [CHILD_REVIEW, { status: RUNNING_STATUS, createdAt: Date.now(), archivedAt: null }],
    [OWNED_REVIEW, { status: RUNNING_STATUS, createdAt: Date.now(), archivedAt: null }],
  ]);
  const race = await startRace({
    maxWorkers: SPARE_SLOTS,
    waitingWorkerGraceMs: GRACE_MS,
    waitingWorkerMaxWaitMs: maxWaitMs,
    otherThreads: threads,
    descendants: new Map([[workerId(1), [CHILD_REVIEW]]]),
    cascade: new Map([[workerId(1), [OWNED_REVIEW]]]),
    workerStatus: () => worker.status,
  });
  await race.dispatch("a");
  return { race, threads, worker };
}

/** The worker ends its turn with no report, as a worker that waits for its reviews does. */
async function endTurnUnreported(waiting: Waiting): Promise<void> {
  waiting.worker.status = TURN_ENDED_STATUS;
  await endTurn(waiting.race.harness, workerId(1));
}

/** A review thread ends its turn, which is the event that wakes a waiting worker. */
async function reviewEnds(waiting: Waiting, threadId: string): Promise<void> {
  const thread = waiting.threads.get(threadId);
  assert.ok(thread !== undefined, `the fake host has no ${threadId}`);
  thread.status = TURN_ENDED_STATUS;
  await endTurn(waiting.race.harness, threadId);
}

async function assertStillWorking(waiting: Waiting, why: string): Promise<void> {
  assert.deepEqual(await openStages(waiting.race.harness), { [FIRST_TICKET_ID]: "working" }, why);
  assert.deepEqual(orchestratorMessages(waiting.race.harness), [], `${why}: the user was told`);
}

async function unreportedTurnWaitsForRunningReviews(): Promise<void> {
  const waiting = await workerWithRunningReviews();
  await endTurnUnreported(waiting);
  await assertStillWorking(waiting, "a worker waiting on its reviews read as ready");
  // One review ends: the other, tied only by lifecycle, still holds it.
  await reviewEnds(waiting, CHILD_REVIEW);
  await pause(PAST_GRACE_MS);
  await assertStillWorking(waiting, "a lifecycle-owned review still ran");
  // The last review ends and the worker never comes back: it settles as before.
  await reviewEnds(waiting, OWNED_REVIEW);
  await pause(PAST_GRACE_MS);
  await waitUntil(
    async () => (await openStages(waiting.race.harness))[FIRST_TICKET_ID] === "ready",
    "the idle worker's ticket to settle after the grace",
  );
  const notices = orchestratorMessages(waiting.race.harness);
  assert.equal(notices.length, 1, "the settle was not announced exactly once");
  assert.ok(notices[0].includes(NOTE_NO_REPORT), "the notice does not say no report came");
}

async function workerThatGoesOnIsNotSettled(): Promise<void> {
  const waiting = await workerWithRunningReviews();
  await endTurnUnreported(waiting);
  // Both reviews end and the worker starts its next turn within the grace.
  await reviewEnds(waiting, CHILD_REVIEW);
  waiting.worker.status = RUNNING_STATUS;
  await reviewEnds(waiting, OWNED_REVIEW);
  await pause(PAST_GRACE_MS);
  await assertStillWorking(waiting, "a worker that went on was settled");
  // Its real result arrives by report, as usual.
  await reportAndEndTurn(waiting.race, { state: "ready", summary: "Done.", delivery: DELIVERY });
  assert.deepEqual(await openStages(waiting.race.harness), { [FIRST_TICKET_ID]: "ready" });
}

async function reportSettlesWhateverRuns(): Promise<void> {
  const waiting = await workerWithRunningReviews();
  await reportAndEndTurn(waiting.race, { state: "ready", summary: "Done.", delivery: DELIVERY });
  assert.deepEqual(
    await openStages(waiting.race.harness),
    { [FIRST_TICKET_ID]: "ready" },
    "a report was held back by threads that still ran",
  );
}

async function unreportedTurnWithNothingRunningSettles(): Promise<void> {
  const waiting = await workerWithRunningReviews();
  await reviewEnds(waiting, CHILD_REVIEW);
  await reviewEnds(waiting, OWNED_REVIEW);
  await endTurnUnreported(waiting);
  assert.deepEqual(
    await openStages(waiting.race.harness),
    { [FIRST_TICKET_ID]: "ready" },
    "a turn end with nothing running did not settle",
  );
}

async function reviewWaitingOnTheUserDoesNotHold(): Promise<void> {
  const waiting = await workerWithRunningReviews();
  // Blocked on a permission prompt: only the user moves it, so they must hear now.
  const child = waiting.threads.get(CHILD_REVIEW);
  assert.ok(child !== undefined, `the fake host has no ${CHILD_REVIEW}`);
  child.pending = true;
  await reviewEnds(waiting, OWNED_REVIEW);
  await endTurnUnreported(waiting);
  assert.deepEqual(
    await openStages(waiting.race.harness),
    { [FIRST_TICKET_ID]: "ready" },
    "a review blocked on the user held its worker's ticket",
  );
}

async function turnThatAlreadyStartedIsNotSettled(): Promise<void> {
  const race = await startRace({
    maxWorkers: SPARE_SLOTS,
    waitingWorkerGraceMs: GRACE_MS,
    // bb lists the worker running again when its tree is read.
    otherThreads: new Map([
      [workerId(1), { status: RUNNING_STATUS, createdAt: Date.now(), archivedAt: null }],
    ]),
  });
  await race.dispatch("a");
  await endTurn(race.harness, workerId(1));
  await pause(PAST_GRACE_MS);
  assert.deepEqual(
    await openStages(race.harness),
    { [FIRST_TICKET_ID]: "working" },
    "a turn end settled over the turn that followed it",
  );
  assert.deepEqual(
    orchestratorMessages(race.harness),
    [],
    "the user heard of a turn still running",
  );
}

/** The worker starts its next turn, as bb tells the plugin. */
async function workerGoesOn(waiting: Waiting): Promise<void> {
  waiting.worker.status = RUNNING_STATUS;
  await waiting.race.harness.emitThreadEvent("thread.active", {
    thread: makeThreadResponse({ id: workerId(1) }),
  });
}

async function waitLimitSettlesWhateverRuns(): Promise<void> {
  const waiting = await workerWithRunningReviews(MAX_WAIT_MS);
  await endTurnUnreported(waiting);
  await pause(PAST_MAX_WAIT_MS);
  // The next look finds the owned review still running, but the limit has passed.
  await reviewEnds(waiting, CHILD_REVIEW);
  await pause(PAST_GRACE_MS);
  await waitUntil(
    async () => (await openStages(waiting.race.harness))[FIRST_TICKET_ID] === "ready",
    "the ticket to settle once the wait limit passed",
  );
}

async function eachWaitHasItsOwnLimit(): Promise<void> {
  const waiting = await workerWithRunningReviews(MAX_WAIT_MS);
  await endTurnUnreported(waiting);
  await pause(PAST_MAX_WAIT_MS);
  // The worker went on and waits again, for a second review round: a new wait.
  await workerGoesOn(waiting);
  await endTurnUnreported(waiting);
  await assertStillWorking(waiting, "a second wait counted the first one's time");
}

export function runWaitingWorkers(): Promise<void> {
  const steps: Step[] = [
    ["an unreported turn waits for running reviews", unreportedTurnWaitsForRunningReviews],
    ["a worker that goes on is not settled", workerThatGoesOnIsNotSettled],
    ["a report settles whatever still runs", reportSettlesWhateverRuns],
    ["an unreported turn with nothing running settles", unreportedTurnWithNothingRunningSettles],
    ["a review waiting on the user does not hold", reviewWaitingOnTheUserDoesNotHold],
    ["a turn that already started is not settled", turnThatAlreadyStartedIsNotSettled],
    ["the wait limit settles whatever runs", waitLimitSettlesWhateverRuns],
    ["each wait has its own limit", eachWaitHasItsOwnLimit],
  ];
  return runSteps("waiting workers", steps, disposeRaces);
}
