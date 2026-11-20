/**
 * A worker is a regular thread, so the user can archive it like any
 * other. bb accepts no message for an archived thread, so an open ticket
 * must never keep such a worker: the archive is the user's own close.
 * bb lets the user undo an archive for a short time and keeps the turn
 * running meanwhile, so the close waits for that time to pass.
 */

import assert from "node:assert/strict";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { SESSION_IDLE_PROMPT } from "../src/constants.ts";
import {
  ARCHIVED_LONG_AGO,
  disposeRaces,
  ONE_SLOT,
  type Race,
  reload,
  startRace,
  workerId,
} from "./smoke-race-host.ts";
import { openStages, orchestratorMessages, threadCalls } from "./smoke-race-queries.ts";
import {
  FIRST_TICKET_ID,
  isToolError,
  pause,
  runSteps,
  type Step,
  textOf,
  waitUntil,
} from "./smoke-support.ts";
import { followUp, reportAndEndTurn } from "./smoke-ticket-steps.ts";

/** An undo window short enough to wait for in a step. */
const SHORT_UNDO_GRACE_MS = 60;
/** Well past the short undo window, so a check that waited for it has run. */
const PAST_UNDO_GRACE_MS = 180;
/** Thirty days: further ahead of the clock than one timer can wait. */
const FAR_AHEAD_MS = 2_592_000_000;
/** More looks than a few short windows hold, and far fewer than a timer that fires at once makes. */
const MAX_LOOKS_IN_A_FEW_WINDOWS = 8;

/** bb reports that the user archived the first ticket's worker thread. */
async function archiveEvent(race: Race): Promise<void> {
  const { errors } = await race.harness.emitThreadEvent("thread.archived", {
    thread: makeThreadResponse({ id: workerId(1) }),
  });
  assert.deepEqual(errors, []);
}

/** One ticket whose worker asked a question, so it stays open with no turn running. */
async function ticketThatWaits(options: Parameters<typeof startRace>[0]): Promise<Race> {
  const race = await startRace(options);
  await race.dispatch("a");
  await reportAndEndTurn(race, {
    state: "question",
    summary: "Waiting for the port.",
    question: "Which port?",
  });
  assert.deepEqual(await openStages(race.harness), { [FIRST_TICKET_ID]: "needs-answer" });
  return race;
}

/** A waiting ticket whose worker a step can archive, with an undo window short enough to wait for. */
async function ticketWithShortUndo(archivedAt: () => number | null): Promise<Race> {
  return await ticketThatWaits({
    maxWorkers: ONE_SLOT,
    workerArchivedAt: archivedAt,
    archiveUndoGraceMs: SHORT_UNDO_GRACE_MS,
  });
}

/** The ticket and its worker are as they were before the archive. */
async function assertUntouched(race: Race, message: string): Promise<void> {
  assert.deepEqual(await openStages(race.harness), { [FIRST_TICKET_ID]: "needs-answer" }, message);
  assert.equal(threadCalls(race.harness, "threads.stop", workerId(1)), 0, message);
}

async function archivedWorkerClosesItsTicket(): Promise<void> {
  let archivedAt: number | null = null;
  const race = await ticketThatWaits({
    maxWorkers: ONE_SLOT,
    workerArchivedAt: () => archivedAt,
  });
  const noticesBefore = orchestratorMessages(race.harness).length;
  archivedAt = ARCHIVED_LONG_AGO;
  await archiveEvent(race);
  assert.deepEqual(
    await openStages(race.harness),
    {},
    "a ticket stayed open with a worker that bb accepts no message for",
  );
  assert.equal(
    threadCalls(race.harness, "threads.stop", workerId(1)),
    1,
    "the worker kept running",
  );
  // The close of a thread's last ticket asks that thread whether it is
  // finished; smoke-self-archive.ts shows that any other close stays silent.
  const notices = orchestratorMessages(race.harness).slice(noticesBefore);
  assert.equal(notices.length, 1, "the last ticket's close sent more than its one request");
  assert.ok(notices[0]?.includes(SESSION_IDLE_PROMPT), "the thread was not asked to check");
  archivedAt = null;
  const resumed = await followUp(race, "Port 8080.");
  assert.equal(isToolError(resumed), false, textOf(resumed));
  assert.equal(threadCalls(race.harness, "threads.unarchive", workerId(1)), 1);
  assert.deepEqual(await openStages(race.harness), { [FIRST_TICKET_ID]: "working" });
}

async function lateArchiveEventKeepsTheTicketOpen(): Promise<void> {
  // The event of an earlier release can arrive after the next message
  // unarchived the worker; bb then says the thread is not archived.
  const race = await ticketThatWaits({ maxWorkers: ONE_SLOT, workerArchivedAt: () => null });
  await archiveEvent(race);
  assert.deepEqual(
    await openStages(race.harness),
    { [FIRST_TICKET_ID]: "needs-answer" },
    "an archive event closed a ticket whose worker is not archived",
  );
}

async function archiveClosesWhenTheUndoWindowEnds(): Promise<void> {
  let archivedAt: number | null = null;
  const race = await ticketWithShortUndo(() => archivedAt);
  archivedAt = Date.now();
  await archiveEvent(race);
  await assertUntouched(race, "an archive the user could still undo changed the ticket");
  await pause(PAST_UNDO_GRACE_MS);
  await waitUntil(
    async () => Object.keys(await openStages(race.harness)).length === 0,
    "the ticket to close when the undo window ended",
  );
  assert.equal(threadCalls(race.harness, "threads.stop", workerId(1)), 1);
}

async function undoneArchiveKeepsTheTicket(): Promise<void> {
  let archivedAt: number | null = null;
  const race = await ticketWithShortUndo(() => archivedAt);
  archivedAt = Date.now();
  await archiveEvent(race);
  // The user takes the archive back before the window ends.
  archivedAt = null;
  await pause(PAST_UNDO_GRACE_MS);
  await assertUntouched(race, "an archive the user undid changed the ticket");
}

async function archiveAheadOfTheClockWaitsOneWindow(): Promise<void> {
  let archivedAt: number | null = null;
  let looks = 0;
  const race = await ticketWithShortUndo(() => {
    looks += 1;
    return archivedAt;
  });
  // The clock was set back after the archive, so the archive lies ahead of it.
  archivedAt = Date.now() + FAR_AHEAD_MS;
  looks = 0;
  await archiveEvent(race);
  await pause(PAST_UNDO_GRACE_MS);
  await assertUntouched(race, "an archive that can still be undone changed the ticket");
  assert.ok(
    looks <= MAX_LOOKS_IN_A_FEW_WINDOWS,
    `the archive was looked at ${looks} times in a few undo windows`,
  );
}

async function unloadedPluginDropsItsArchiveCheck(): Promise<void> {
  let archivedAt: number | null = null;
  const race = await ticketWithShortUndo(() => archivedAt);
  archivedAt = Date.now();
  await archiveEvent(race);
  // bb unloads the plugin and refuses every later call of that instance,
  // so a check that still ran would show as a logged error.
  await race.harness.dispose();
  await pause(PAST_UNDO_GRACE_MS);
  assert.deepEqual(
    race.harness.logEntries.filter((entry) => entry.level === "error"),
    [],
    "a plugin that bb had unloaded still ran its archive check",
  );
}

async function workerArchivedWhileDownClosesAtLoad(): Promise<void> {
  let archivedAt: number | null = null;
  const race = await ticketThatWaits({
    maxWorkers: ONE_SLOT,
    workerArchivedAt: () => archivedAt,
  });
  archivedAt = ARCHIVED_LONG_AGO;
  const reloaded = await reload(race);
  // The catch-up after a load is not awaited by the load itself.
  await waitUntil(
    async () => Object.keys(await openStages(reloaded)).length === 0,
    "the ticket of a worker archived while the plugin was down to close",
  );
}
const STEPS: readonly Step[] = [
  ["an archived worker closes its ticket", archivedWorkerClosesItsTicket],
  ["a late archive event keeps the ticket open", lateArchiveEventKeepsTheTicketOpen],
  ["an archive closes its ticket when the undo window ends", archiveClosesWhenTheUndoWindowEnds],
  ["an archive the user undid keeps the ticket", undoneArchiveKeepsTheTicket],
  ["an archive ahead of the clock waits one window at most", archiveAheadOfTheClockWaitsOneWindow],
  ["an unloaded plugin drops its archive check", unloadedPluginDropsItsArchiveCheck],
  [
    "a worker archived while the plugin was down closes at load",
    workerArchivedWhileDownClosesAtLoad,
  ],
];

function runArchive(): Promise<void> {
  return runSteps("archive", STEPS, disposeRaces);
}

export { runArchive };
