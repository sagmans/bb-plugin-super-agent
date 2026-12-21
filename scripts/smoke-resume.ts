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
import {
  disposeRaces,
  endTurn,
  ONE_SLOT,
  RUNNING_STATUS,
  startRace,
  threadGoneError,
  workerId,
} from "./smoke-race-host.ts";
import { openStages, orchestratorMessages, threadCalls } from "./smoke-race-queries.ts";
import { expectNewWorker, RESUME_WORKSPACE_STEPS } from "./smoke-resume-workspace.ts";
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
const LOOKUP_FAILURE = "the server is restarting";
/** What the user reads when the worker of a closed ticket could not be woken. */
const WAKE_REFUSAL = "Could not wake the worker";
/** The one notice a ticket sends when it closes itself, before any resume. */
const NOTICES_BEFORE_RESUME = 1;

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
  ...RESUME_WORKSPACE_STEPS,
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
