/**
 * Workspace, clone, and worktree resume smoke steps extracted from
 * `scripts/smoke-resume.ts` to keep each smoke module focused and under size limits.
 */

import assert from "node:assert/strict";
import { WorkerCloneError } from "../src/worker-clone-error.ts";
import { clonePath } from "./smoke-race-fakes.ts";
import { ONE_SLOT, type Race, workerId } from "./smoke-race-host.ts";
import { openStages, orchestratorMessages, threadCalls } from "./smoke-race-queries.ts";
import { FIRST_TICKET_ID, isToolError, type Step, textOf } from "./smoke-support.ts";
import { followUp, ticketThatClosedItself } from "./smoke-ticket-steps.ts";

const FOLLOW_UP = "Also add a keyboard shortcut for it.";
const RESTORE_FAILURE = "the branch no longer exists";
const LEGACY_WORKTREE = "/bb/worktrees/thr_legacy-1";
const CLONE_FAILURE = "The folder is not the ticket's clone.";
const WAKE_REFUSAL = "Could not wake the worker";
const NOTICES_BEFORE_RESUME = 1;
const WORKSPACE_READY_STATUS = "idle";
const WAKE_ORDER = [
  "threads.unarchive",
  "threads.restoreEnvironment",
  "threads.wait",
  "threads.send",
];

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

const RESUME_WORKSPACE_STEPS: Step[] = [
  ["a resume restores the worker's destroyed workspace", resumeRestoresTheWorkspace],
  ["a resume whose workspace is lost starts a new worker", resumeWithLostWorkspaceStartsNewWorker],
  ["a resume makes the ticket's clone again", resumeMakesTheCloneAgain],
  ["a resume leaves a destroyed bb worktree alone", () => resumeLeavesTheWorktree(true)],
  ["a resume replaces a worker that still has a bb worktree", () => resumeLeavesTheWorktree(false)],
  ["a resume that cannot make the clone gives the reason", resumeWithNoCloneGivesTheReason],
];

export { expectNewWorker, RESUME_WORKSPACE_STEPS };
