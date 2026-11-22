/**
 * A ticket's close clears the threads its worker started outside its own
 * thread tree, such as a thread for another Linear issue. bb archives the
 * worker's children with the worker; these it cannot tie to the worker,
 * so the worker names them in its report. The ids come from an agent, so
 * the close leaves alone a thread that still runs, one older than the
 * ticket, and any thread the plugin still needs.
 */

import assert from "node:assert/strict";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { TOOL_DETAIL, TOOL_REPORT } from "../src/constants.ts";
import {
  disposeRaces,
  endTurn,
  FAILED_STATUS,
  ORCHESTRATOR_ID,
  type Race,
  RUNNING_STATUS,
  SPARE_SLOTS,
  startRace,
  TURN_ENDED_STATUS,
  workerId,
} from "./smoke-race-host.ts";
import { openStages, threadCalls } from "./smoke-race-queries.ts";
import type { OtherThread } from "./smoke-race-threads.ts";
import {
  FIRST_TICKET_ID,
  isToolError,
  pause,
  runSteps,
  SECOND_TICKET_ID,
  type Step,
  textOf,
  waitUntil,
} from "./smoke-support.ts";
import { ANSWER, followUp, reportAndEndTurn } from "./smoke-ticket-steps.ts";

const ARCHIVE = "threads.archive";
/** A finished thread for another issue: the close must archive it. */
const DONE_THREAD = "thr_issue_done";
/** A thread for another issue that still runs at the close. */
const BUSY_THREAD = "thr_issue_busy";
/** A thread from before the ticket: no worker of it can have started it. */
const OLD_THREAD = "thr_user_old";
/** Long enough for the related-thread checks after a release to finish, were one to archive. */
const RELEASE_SETTLE_MS = 30;
/** Far before any ticket of a run. */
const LONG_AGO = 1;

/** Threads a worker may name; `runningTicket` makes each newer than the ticket unless it is old. */
function otherThreads(): Map<string, OtherThread> {
  return new Map([
    [DONE_THREAD, { status: TURN_ENDED_STATUS, createdAt: LONG_AGO, archivedAt: null }],
    [BUSY_THREAD, { status: RUNNING_STATUS, createdAt: LONG_AGO, archivedAt: null }],
    [OLD_THREAD, { status: TURN_ENDED_STATUS, createdAt: LONG_AGO, archivedAt: null }],
  ]);
}

/** What a step's fake host holds besides the worker and the Super Agent thread. */
interface Host {
  threads: Map<string, OtherThread>;
  /** Ids that stay older than the ticket; every other thread is made newer. */
  old?: readonly string[];
  descendants?: Map<string, readonly string[]>;
  cascade?: Map<string, readonly string[]>;
}

/** One open ticket with its worker running, on a host that knows the threads. */
async function runningTicket(host: Host): Promise<Race> {
  const { threads, old = [OLD_THREAD], descendants, cascade } = host;
  const race = await startRace({
    maxWorkers: SPARE_SLOTS,
    otherThreads: threads,
    descendants,
    cascade,
  });
  await race.dispatch("a");
  // Created by the worker, so after the ticket, whatever the clock read at setup.
  for (const [threadId, thread] of threads) {
    if (!old.includes(threadId)) {
      thread.createdAt = Date.now() + 1;
    }
  }
  return race;
}

function threadIn(threads: Map<string, OtherThread>, threadId: string): OtherThread {
  const thread = threads.get(threadId);
  assert.ok(thread !== undefined, `the fake host has no ${threadId}`);
  return thread;
}

const archives = (race: Race, threadId: string) => threadCalls(race.harness, ARCHIVE, threadId);

/** The release after a close runs once its notice is queued, so a step waits for the archive. */
function archived(race: Race, threadId: string, label: string): Promise<void> {
  return waitUntil(() => archives(race, threadId) === 1, label);
}

async function closeArchivesOnlyFinishedRelatedThreads(): Promise<void> {
  const threads = otherThreads();
  const race = await runningTicket({ threads });
  await reportAndEndTurn(race, {
    state: "ready",
    summary: ANSWER,
    threads: [DONE_THREAD, BUSY_THREAD, OLD_THREAD, ORCHESTRATOR_ID, workerId(1)],
  });
  assert.deepEqual(
    await openStages(race.harness),
    {},
    "a ready report with no delivery stayed open",
  );
  await archived(race, DONE_THREAD, "a finished related thread to be archived at the close");
  assert.equal(archives(race, BUSY_THREAD), 0, "a related thread was archived while it ran");
  assert.equal(archives(race, OLD_THREAD), 0, "a thread older than the ticket was archived");
  assert.equal(archives(race, ORCHESTRATOR_ID), 0, "a report archived a Super Agent thread");
  assert.equal(archives(race, workerId(1)), 1, "the worker was archived more than once");
  // The busy thread finishes later: its turn end archives it.
  threadIn(threads, BUSY_THREAD).status = TURN_ENDED_STATUS;
  await endTurn(race.harness, BUSY_THREAD);
  await archived(race, BUSY_THREAD, "a related thread to be archived when it finished");
  // The user brings it back and works in it: it is never archived again.
  threadIn(threads, BUSY_THREAD).archivedAt = null;
  await endTurn(race.harness, BUSY_THREAD);
  await endTurn(race.harness, BUSY_THREAD);
  assert.equal(archives(race, BUSY_THREAD), 1, "a thread the user restored was archived again");
}

async function openTicketKeepsItsRelatedThreads(): Promise<void> {
  const race = await runningTicket({ threads: otherThreads() });
  await reportAndEndTurn(race, {
    state: "question",
    summary: "Waiting.",
    question: "Which port?",
    threads: [DONE_THREAD],
  });
  await endTurn(race.harness, DONE_THREAD);
  assert.equal(archives(race, DONE_THREAD), 0, "an open ticket lost a related thread");
  const detail = await race.harness.callAgentTool(
    TOOL_DETAIL,
    { ticketId: FIRST_TICKET_ID },
    { threadId: ORCHESTRATOR_ID },
  );
  assert.ok(textOf(detail).includes(DONE_THREAD), "the ticket detail does not track the thread");
}

async function threadInUseByAnOpenTicketStays(): Promise<void> {
  const race = await runningTicket({ threads: otherThreads() });
  await race.dispatch("b");
  // Both workers name the same thread; only the first ticket closes.
  await reportAndEndTurn(
    race,
    { state: "question", summary: "W.", question: "Q?", threads: [DONE_THREAD] },
    workerId(2),
  );
  await reportAndEndTurn(race, { state: "ready", summary: ANSWER, threads: [DONE_THREAD] });
  assert.deepEqual(await openStages(race.harness), { [SECOND_TICKET_ID]: "needs-answer" });
  // The related threads are looked at right after the worker's release.
  await waitUntil(
    () => threadCalls(race.harness, "threads.stop", workerId(1)) === 1,
    "the closed ticket's worker to be released",
  );
  await pause(RELEASE_SETTLE_MS);
  assert.equal(archives(race, DONE_THREAD), 0, "a thread an open ticket still tracks was archived");
}

async function malformedThreadIdIsRefused(): Promise<void> {
  const race = await runningTicket({ threads: otherThreads() });
  await assert.rejects(
    race.harness.callAgentTool(
      TOOL_REPORT,
      { state: "ready", summary: ANSWER, threads: ["../thr_x"] },
      { threadId: workerId(1) },
    ),
    "a malformed thread id was accepted",
  );
}

async function resumedTicketKeepsTrackingItsThreads(): Promise<void> {
  const threads = otherThreads();
  const race = await runningTicket({ threads });
  await reportAndEndTurn(race, { state: "ready", summary: ANSWER, threads: [BUSY_THREAD] });
  const resumed = await followUp(race, "One more thing.");
  assert.equal(isToolError(resumed), false, textOf(resumed));
  // The thread finishes while the ticket is open again: it stays.
  threadIn(threads, BUSY_THREAD).status = TURN_ENDED_STATUS;
  await race.harness.emitThreadEvent("thread.idle", {
    thread: makeThreadResponse({ id: BUSY_THREAD }),
    lastAssistantText: null,
  });
  assert.equal(archives(race, BUSY_THREAD), 0, "a resumed ticket lost a related thread");
  // The next close archives it, though the report named no thread.
  await reportAndEndTurn(race, { state: "ready", summary: ANSWER });
  await archived(race, BUSY_THREAD, "an earlier report's thread to be archived at the next close");
}

/** A thread below a related thread: its review child, or a thread whose lifecycle it owns. */
const REVIEW_CHILD = "thr_issue_review";

/** How the fake host ties REVIEW_CHILD to DONE_THREAD. */
type Tie = "descendants" | "cascade";

/** A closed ticket whose related thread DONE_THREAD has REVIEW_CHILD below it, in `status`. */
async function closedWithChild(tie: Tie, status: string): Promise<Host & { race: Race }> {
  const threads = otherThreads();
  threads.set(REVIEW_CHILD, { status, createdAt: LONG_AGO, archivedAt: null });
  const host: Host = { threads, [tie]: new Map([[DONE_THREAD, [REVIEW_CHILD]]]) };
  const race = await runningTicket(host);
  await reportAndEndTurn(race, { state: "ready", summary: ANSWER, threads: [DONE_THREAD] });
  await waitUntil(
    () => threadCalls(race.harness, "threads.stop", workerId(1)) === 1,
    "the closed ticket's worker to be released",
  );
  await pause(RELEASE_SETTLE_MS);
  return { ...host, race };
}

/** A running thread below holds its related thread, however bb ties them, until it finishes. */
async function runningChildHolds(tie: Tie): Promise<void> {
  const { race, threads } = await closedWithChild(tie, RUNNING_STATUS);
  assert.equal(archives(race, DONE_THREAD), 0, `a thread was archived while its ${tie} ran`);
  // The child finishes: its turn end lets the parent go.
  threadIn(threads, REVIEW_CHILD).status = TURN_ENDED_STATUS;
  await endTurn(race.harness, REVIEW_CHILD);
  await archived(race, DONE_THREAD, `the thread to be archived once its ${tie} finished`);
}

async function failedChildKeepsItsParentInView(): Promise<void> {
  const { race } = await closedWithChild("descendants", FAILED_STATUS);
  await endTurn(race.harness, DONE_THREAD);
  assert.equal(archives(race, DONE_THREAD), 0, "a thread with a failed child was hidden");
}

async function failedThreadStaysInView(): Promise<void> {
  const threads = otherThreads();
  threadIn(threads, DONE_THREAD).status = FAILED_STATUS;
  const race = await runningTicket({ threads });
  await reportAndEndTurn(race, { state: "ready", summary: ANSWER, threads: [DONE_THREAD] });
  await waitUntil(
    () => threadCalls(race.harness, "threads.stop", workerId(1)) === 1,
    "the closed ticket's worker to be released",
  );
  await pause(RELEASE_SETTLE_MS);
  assert.equal(archives(race, DONE_THREAD), 0, "a failed related thread was hidden");
}

/** An idle thread whose result the user has not read, or that waits on the user, is not done. */
async function unseenThreadWaitsUntilRead(): Promise<void> {
  const threads = otherThreads();
  threadIn(threads, DONE_THREAD).unread = true;
  threadIn(threads, BUSY_THREAD).status = TURN_ENDED_STATUS;
  threadIn(threads, BUSY_THREAD).pending = true;
  const race = await runningTicket({ threads });
  await reportAndEndTurn(race, {
    state: "ready",
    summary: ANSWER,
    threads: [DONE_THREAD, BUSY_THREAD],
  });
  await waitUntil(
    () => threadCalls(race.harness, "threads.stop", workerId(1)) === 1,
    "the closed ticket's worker to be released",
  );
  await pause(RELEASE_SETTLE_MS);
  assert.equal(archives(race, DONE_THREAD), 0, "a thread with an unread result was archived");
  assert.equal(archives(race, BUSY_THREAD), 0, "a thread waiting on the user was archived");
  // The user reads one and answers the other; any later turn end archives both.
  threadIn(threads, DONE_THREAD).unread = false;
  threadIn(threads, BUSY_THREAD).pending = false;
  await endTurn(race.harness, workerId(1));
  await archived(race, DONE_THREAD, "a thread to be archived once its result was read");
  await archived(race, BUSY_THREAD, "a thread to be archived once it waited on nothing");
}

const STEPS: readonly Step[] = [
  ["an unread or waiting thread stays until it is done", unseenThreadWaitsUntilRead],
  ["a close archives only finished related threads", closeArchivesOnlyFinishedRelatedThreads],
  ["an open ticket keeps its related threads", openTicketKeepsItsRelatedThreads],
  ["a thread an open ticket tracks stays", threadInUseByAnOpenTicketStays],
  ["a malformed thread id is refused", malformedThreadIdIsRefused],
  ["a resumed ticket keeps tracking its threads", resumedTicketKeepsTrackingItsThreads],
  ["a running child holds its parent until it finishes", () => runningChildHolds("descendants")],
  ["a running lifecycle-owned thread holds its owner", () => runningChildHolds("cascade")],
  ["a failed child keeps its parent in view", failedChildKeepsItsParentInView],
  ["a failed related thread stays in view", failedThreadStaysInView],
];

function runRelatedThreads(): Promise<void> {
  return runSteps("related-threads", STEPS, disposeRaces);
}

export { runRelatedThreads };
