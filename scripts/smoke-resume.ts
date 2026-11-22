/**
 * The resume of a closed ticket, as the dsh-superagent design asks: the
 * user's next message continues the work. The steps prove that the ticket
 * gets its own worker back with its workspace, that a resume which fails
 * leaves the ticket closed and its worker released, and that a worker
 * which can never run again is replaced by a new one that gets the user's
 * words.
 */

import assert from "node:assert/strict";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { WorkerCloneError } from "../src/worker-clone-error.ts";
import {
  clonePath,
  disposeRaces,
  endTurn,
  ONE_SLOT,
  type Race,
  RUNNING_STATUS,
  startRace,
  threadGoneError,
  workerId,
} from "./smoke-race-host.ts";
import { openStages, orchestratorMessages, threadCalls } from "./smoke-race-queries.ts";
import {
  FIRST_TICKET_ID,
  held,
  isToolError,
  runSteps,
  type Step,
  textOf,
  waitUntil,
} from "./smoke-support.ts";
import {
  ANSWER,
  DELIVERY,
  followUp,
  reportAndEndTurn,
  ticketThatClosedItself,
} from "./smoke-ticket-steps.ts";

const FOLLOW_UP = "Also add a keyboard shortcut for it.";
const SEND_FAILURE = "the host is offline";
const RESTORE_FAILURE = "the branch no longer exists";
const LOOKUP_FAILURE = "the server is restarting";
/** Where a worker of an earlier plugin version runs: a bb worktree, not the ticket's clone. */
const LEGACY_WORKTREE = "/bb/worktrees/thr_legacy-1";
/** A clone failure that the same message would meet again. */
const CLONE_FAILURE = "The folder is not the ticket's clone.";
/** What the user reads when the worker of a closed ticket could not be woken. */
const WAKE_REFUSAL = "Could not wake the worker";
/** The one notice a ticket sends when it closes itself, before any resume. */
const NOTICES_BEFORE_RESUME = 1;
/** The status the plugin must wait for before it sends to a restored worker. */
const WORKSPACE_READY_STATUS = "idle";
/** The calls that wake a worker whose workspace was destroyed, in the order that makes the send safe. */
const WAKE_ORDER = [
  "threads.unarchive",
  "threads.restoreEnvironment",
  "threads.wait",
  "threads.send",
];

async function messageResumesClosedTicket(): Promise<void> {
  const race = await ticketThatClosedItself({ maxWorkers: ONE_SLOT });
  const resumed = await followUp(race, FOLLOW_UP);
  assert.equal(isToolError(resumed), false, textOf(resumed));
  assert.equal(threadCalls(race.harness, "threads.unarchive", workerId(1)), 1);
  assert.equal(threadCalls(race.harness, "threads.send", workerId(1)), 1);
  assert.equal(race.workerSpawns().length, 1, "the resume started a new worker and lost context");
  assert.equal((await openStages(race.harness))[FIRST_TICKET_ID], "working");
  await reportAndEndTurn(race, { state: "ready", summary: "Shortcut added.", delivery: DELIVERY });
  assert.equal((await openStages(race.harness))[FIRST_TICKET_ID], "ready");
}

async function messageResumesTicketTheUserClosed(): Promise<void> {
  const race = await startRace({ maxWorkers: ONE_SLOT });
  await race.dispatch("a");
  await reportAndEndTurn(race, { state: "ready", summary: "Toggle added.", delivery: DELIVERY });
  await race.harness.callRpc("ticket_close", { ticketId: FIRST_TICKET_ID });
  assert.deepEqual(await openStages(race.harness), {});
  const resumed = await followUp(race, FOLLOW_UP);
  assert.equal(isToolError(resumed), false, textOf(resumed));
  assert.equal((await openStages(race.harness))[FIRST_TICKET_ID], "working");
}

async function failedResumeClosesTheTicketAgain(): Promise<void> {
  const race = await ticketThatClosedItself({
    maxWorkers: ONE_SLOT,
    sendToWorker: () => Promise.reject(new Error(SEND_FAILURE)),
  });
  const releasedByClose = threadCalls(race.harness, "threads.archive", workerId(1));
  assert.equal(isToolError(await followUp(race, FOLLOW_UP)), true);
  assert.deepEqual(await openStages(race.harness), {}, "a resume that failed left the ticket open");
  assert.ok(
    threadCalls(race.harness, "threads.archive", workerId(1)) > releasedByClose,
    "a resume that failed left the worker unarchived",
  );
}

async function resumeWithGoneWorkerStartsNewOne(): Promise<void> {
  const race = await ticketThatClosedItself({
    maxWorkers: ONE_SLOT,
    unarchiveWorker: () => Promise.reject(threadGoneError()),
  });
  await expectNewWorker(race);
}

/** The follow-up to a closed ticket must start a second worker that gets the user's words. */
async function expectNewWorker(race: Race): Promise<void> {
  const restarted = await followUp(race, FOLLOW_UP);
  assert.equal(isToolError(restarted), false, textOf(restarted));
  assert.equal(race.workerSpawns().length, 2, "the resume did not start a new worker");
  const prompt = race.workerSpawns()[1]?.prompt ?? "";
  assert.ok(prompt.includes(FOLLOW_UP), "the new worker did not get the user's follow-up");
  assert.equal((await openStages(race.harness))[FIRST_TICKET_ID], "working");
  assert.equal(
    orchestratorMessages(race.harness).length,
    NOTICES_BEFORE_RESUME,
    "a worker lost by a closed ticket took the user's attention",
  );
}

async function resumeRestoresTheWorkspace(): Promise<void> {
  const race = await ticketThatClosedItself({
    maxWorkers: ONE_SLOT,
    plainFolder: true,
    archiveDestroysWorkspace: true,
  });
  const callsBeforeResume = race.harness.sdk.calls.length;
  const resumed = await followUp(race, FOLLOW_UP);
  assert.equal(isToolError(resumed), false, textOf(resumed));
  assert.equal(
    threadCalls(race.harness, "threads.restoreEnvironment", workerId(1)),
    1,
    "the resume sent to a worker whose workspace was destroyed",
  );
  const waking = race.harness.sdk.calls.slice(callsBeforeResume).filter(({ path, args }) => {
    // Not every bb call takes an argument.
    const [first] = args as [{ threadId?: string } | undefined];
    return WAKE_ORDER.includes(path) && first?.threadId === workerId(1);
  });
  assert.deepEqual(
    waking.map(({ path }) => path),
    WAKE_ORDER,
    "the message was sent before the workspace was ready",
  );
  const [waited] = race.harness.sdk.callsTo("threads.wait") as [[{ status?: string }]];
  assert.equal(waited[0].status, WORKSPACE_READY_STATUS);
  assert.equal(race.workerSpawns().length, 1, "the resume started a new worker and lost context");
}

async function resumeWithLostWorkspaceStartsNewWorker(): Promise<void> {
  const race = await ticketThatClosedItself({
    maxWorkers: ONE_SLOT,
    plainFolder: true,
    archiveDestroysWorkspace: true,
    restoreWorkspace: () => Promise.reject(new Error(RESTORE_FAILURE)),
  });
  const releasedByClose = threadCalls(race.harness, "threads.archive", workerId(1));
  await expectNewWorker(race);
  assert.ok(
    threadCalls(race.harness, "threads.archive", workerId(1)) > releasedByClose,
    "the worker that could not be restored stayed unarchived",
  );
  assert.equal(threadCalls(race.harness, "threads.send", workerId(1)), 0);
}

/**
 * The close of a ticket removed its clone, so the resume makes it again
 * before the worker gets the message, and the worker keeps its context.
 */
async function resumeMakesTheCloneAgain(): Promise<void> {
  const race = await ticketThatClosedItself({ maxWorkers: ONE_SLOT });
  assert.deepEqual(
    race.cloneCalls.retired,
    [FIRST_TICKET_ID],
    "the close left the clone unchecked",
  );
  const clonesBeforeResume = race.cloneCalls.ensured.length;
  const resumed = await followUp(race, FOLLOW_UP);
  assert.equal(isToolError(resumed), false, textOf(resumed));
  assert.equal(race.cloneCalls.ensured.length, clonesBeforeResume + 1, "the resume made no clone");
  assert.equal(race.workerSpawns().length, 1, "the resume started a new worker and lost context");
}

/**
 * A worker from an earlier plugin version runs in a bb worktree. Whether
 * bb destroyed that worktree at the archive or left it, the resume must
 * not put the worker back to work there: a new worker in the ticket's
 * clone takes the message.
 */
async function resumeLeavesTheWorktree(archiveDestroysWorkspace: boolean): Promise<void> {
  const race = await ticketThatClosedItself({
    maxWorkers: ONE_SLOT,
    archiveDestroysWorkspace,
    workerFolder: LEGACY_WORKTREE,
  });
  await expectNewWorker(race);
  assert.equal(race.workerSpawns()[1]?.environment?.workspace?.path, clonePath(FIRST_TICKET_ID));
  assert.equal(
    threadCalls(race.harness, "threads.restoreEnvironment", workerId(1)),
    0,
    "the resume asked bb for a worktree",
  );
  assert.equal(threadCalls(race.harness, "threads.send", workerId(1)), 0);
}

/**
 * A clone that cannot be made fails the same way on the next try, so the
 * user reads the reason and is not asked to send the message again.
 */
async function resumeWithNoCloneGivesTheReason(): Promise<void> {
  const failures: Error[] = [];
  const race = await ticketThatClosedItself({
    maxWorkers: ONE_SLOT,
    cloneFailure: () => failures[0],
  });
  failures.push(new WorkerCloneError(CLONE_FAILURE));
  const refused = await followUp(race, FOLLOW_UP);
  assert.equal(isToolError(refused), true);
  assert.ok(textOf(refused).includes(CLONE_FAILURE), textOf(refused));
  assert.equal(textOf(refused).includes(WAKE_REFUSAL), false, textOf(refused));
  assert.deepEqual(await openStages(race.harness), {}, "the ticket did not stay closed");
}

/**
 * bb reports a turn end for a worker it has just woken, before the user's
 * message has reached it. That is bb settling the wake, not the worker's
 * answer: the ticket must stay at work and the user must hear nothing.
 */
async function turnEndDuringResumeIsNotAnAnswer(): Promise<void> {
  const send = held<unknown>();
  const race = await ticketThatClosedItself({
    maxWorkers: ONE_SLOT,
    sendToWorker: () => send.promise,
  });
  const resuming = followUp(race, FOLLOW_UP);
  await waitUntil(
    () => threadCalls(race.harness, "threads.send", workerId(1)) === 1,
    "the resume send",
  );
  await endTurn(race.harness, workerId(1));
  assert.equal(
    (await openStages(race.harness))[FIRST_TICKET_ID],
    "working",
    "the wake settled the ticket it had just resumed",
  );
  assert.equal(
    orchestratorMessages(race.harness).length,
    NOTICES_BEFORE_RESUME,
    "the wake took the user's attention",
  );
  send.finish({});
  const resumed = await resuming;
  assert.equal(isToolError(resumed), false, textOf(resumed));
}

/**
 * A wake that fails in passing must leave nothing half done: the ticket
 * stays closed, the worker is released again, and the same message works
 * when it is sent again.
 */
async function failedWakeLeavesTheTicketClosed(): Promise<void> {
  // An object, so the step can change what the host answers after setup.
  const lookup: { fails: boolean } = { fails: false };
  const race = await ticketThatClosedItself({
    maxWorkers: ONE_SLOT,
    workerStatus: () => {
      if (lookup.fails) {
        throw new Error(LOOKUP_FAILURE);
      }
      return RUNNING_STATUS;
    },
  });
  const releasedByClose = threadCalls(race.harness, "threads.archive", workerId(1));
  lookup.fails = true;
  const refused = await followUp(race, FOLLOW_UP);
  assert.ok(textOf(refused).includes(WAKE_REFUSAL), textOf(refused));
  assert.deepEqual(await openStages(race.harness), {}, "a wake that failed opened the ticket");
  assert.ok(
    threadCalls(race.harness, "threads.archive", workerId(1)) > releasedByClose,
    "a wake that failed left the worker unarchived",
  );
  lookup.fails = false;
  const resumed = await followUp(race, FOLLOW_UP);
  assert.equal(isToolError(resumed), false, textOf(resumed));
  assert.equal(threadCalls(race.harness, "threads.send", workerId(1)), 1);
  assert.equal(race.workerSpawns().length, 1, "the resume started a new worker and lost context");
}

/**
 * The user writes to a ticket while its worker runs, and the worker then
 * reports a result with nothing to review. bb may hold that message
 * behind the turn, so the ticket must stay open with its worker; the next
 * turn may close it.
 */
async function messageDuringTurnKeepsTheTicketOpen(): Promise<void> {
  const race = await startRace({ maxWorkers: ONE_SLOT });
  await race.dispatch("a");
  const sent = await followUp(race, FOLLOW_UP);
  assert.equal(isToolError(sent), false, textOf(sent));
  await reportAndEndTurn(race, { state: "ready", summary: ANSWER });
  assert.equal(
    (await openStages(race.harness))[FIRST_TICKET_ID],
    "ready",
    "a ticket closed over a message the user sent during the turn",
  );
  assert.equal(threadCalls(race.harness, "threads.archive", workerId(1)), 0);
  // bb starts the turn that carries the held message; its result may close.
  await race.harness.emitThreadEvent("thread.active", {
    thread: makeThreadResponse({ id: workerId(1) }),
  });
  await reportAndEndTurn(race, { state: "ready", summary: ANSWER });
  assert.deepEqual(await openStages(race.harness), {}, "the next turn could not close the ticket");
}

const RESUME: Step[] = [
  ["a message resumes a closed ticket with its own worker", messageResumesClosedTicket],
  ["a message resumes a ticket the user closed", messageResumesTicketTheUserClosed],
  ["a resume that cannot be sent closes the ticket again", failedResumeClosesTheTicketAgain],
  ["a resume whose worker is gone starts a new worker", resumeWithGoneWorkerStartsNewOne],
  ["a resume restores the worker's destroyed workspace", resumeRestoresTheWorkspace],
  ["a resume whose workspace is lost starts a new worker", resumeWithLostWorkspaceStartsNewWorker],
  ["a resume makes the ticket's clone again", resumeMakesTheCloneAgain],
  ["a resume leaves a destroyed bb worktree alone", () => resumeLeavesTheWorktree(true)],
  ["a resume replaces a worker that still has a bb worktree", () => resumeLeavesTheWorktree(false)],
  ["a resume that cannot make the clone gives the reason", resumeWithNoCloneGivesTheReason],
  ["a turn end during a resume is not the worker's answer", turnEndDuringResumeIsNotAnAnswer],
  [
    "a resume that cannot wake the worker leaves the ticket closed",
    failedWakeLeavesTheTicketClosed,
  ],
  ["a message during a turn keeps the ticket open", messageDuringTurnKeepsTheTicketOpen],
];

function runResume(): Promise<void> {
  return runSteps("resume", RESUME, disposeRaces);
}

export { runResume };
