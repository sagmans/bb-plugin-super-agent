/**
 * Retries of a ticket, as the dsh-superagent design asks: a ticket that
 * failed or is blocked runs again only when the user asks for it. The
 * steps prove each way a retry sets a worker to work, and that a retry
 * which is refused or fails changes nothing.
 */

import assert from "node:assert/strict";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import {
  RERUN_QUEUED,
  RETRY_MESSAGE,
  RETRY_REASON,
  RETRY_WAITING_CODE,
  TOOL_RETRY,
} from "../src/constants.ts";
import {
  disposeRaces,
  FAILED_STATUS,
  GONE_STATUS,
  ONE_SLOT,
  ORCHESTRATOR_ID,
  type Race,
  RUNNING_STATUS,
  SPARE_SLOTS,
  type Spawned,
  startRace,
  TURN_ENDED_STATUS,
  workerId,
} from "./smoke-race-host.ts";
import {
  openStages,
  openTickets,
  orchestratorMessages,
  threadCalls,
} from "./smoke-race-queries.ts";
import {
  FIRST_TICKET_ID,
  isToolError,
  runSteps,
  SECOND_TICKET_ID,
  type Step,
  textOf,
} from "./smoke-support.ts";
import { DELIVERY, reportAndEndTurn } from "./smoke-ticket-steps.ts";

const SEND_FAILURE = "the server is restarting";
const SPAWN_FAILURE = "the host refused the workspace";
const TURN_FAILURE = "provider unavailable";
/** What the user reads when a ticket that did not fail is tried again. */
const STAGE_REFUSAL = "Only a failed or blocked ticket can be tried again";
/** What the user reads when a retry would run more workers than the limit. */
const LIMIT_REFUSAL = "No worker slot is free";
/** What the user reads when bb already holds its own rerun of the turn. */
const WAITING_REFUSAL = "bb already waits to run the failed turn";
/** The words that mark a user follow-up in a worker prompt; a retry adds none. */
const FOLLOW_UP_MARK = "Follow-up from the user";
const READY_REPORT = { state: "ready", summary: "Toggle added.", delivery: DELIVERY };
/** The fields bb's error carries when a turn already has a rerun waiting. */
const RETRY_WAITING = { code: RETRY_WAITING_CODE };
/** bb's answer to a rerun that waits behind a busy thread. */
const QUEUED_RERUN = { delivery: RERUN_QUEUED, waitingOn: { kind: "thread-busy" } };

function retry(race: Race, ticketId = FIRST_TICKET_ID) {
  return race.harness.callAgentTool(TOOL_RETRY, { ticketId }, { threadId: ORCHESTRATOR_ID });
}

/** bb reports that a worker's turn failed. */
async function failTurn(race: Race, threadId: string): Promise<void> {
  await race.harness.emitThreadEvent("thread.failed", {
    thread: makeThreadResponse({ id: threadId }),
    error: TURN_FAILURE,
  });
}

/**
 * One ticket whose worker turn failed in bb, as a provider outage leaves
 * it. The worker runs while it starts, so the failure event, not the
 * lookup at launch, is what fails the ticket.
 */
async function ticketWithFailedTurn(options: Parameters<typeof startRace>[0]): Promise<Race> {
  const worker: { status: string } = { status: RUNNING_STATUS };
  const race = await startRace({ workerStatus: () => worker.status, ...options });
  await race.dispatch("a");
  worker.status = FAILED_STATUS;
  await failTurn(race, workerId(1));
  const ticket = (await openTickets(race.harness))[FIRST_TICKET_ID];
  assert.equal(ticket?.stage, "failed");
  assert.ok(ticket?.summary?.includes(TURN_FAILURE), "the failure event did not fail the ticket");
  return race;
}

async function retryRunsFailedTurnAgain(): Promise<void> {
  const race = await ticketWithFailedTurn({ maxWorkers: ONE_SLOT });
  const retried = await retry(race);
  assert.equal(isToolError(retried), false, textOf(retried));
  const reruns = race.harness.sdk.callsTo("threads.retry") as [
    [{ threadId: string; reason?: string }],
  ];
  assert.deepEqual(
    reruns.map(([args]) => args),
    [{ threadId: workerId(1), reason: RETRY_REASON }],
    "the failed turn did not run again",
  );
  assert.equal(threadCalls(race.harness, "threads.send", workerId(1)), 0);
  assert.equal(race.workerSpawns().length, 1, "the retry started a new worker and lost context");
  assert.equal((await openStages(race.harness))[FIRST_TICKET_ID], "working");
}

async function retryTellsAnIdleWorkerToContinue(): Promise<void> {
  // An object, so the step can change what the host answers after setup.
  const worker: { status: string } = { status: RUNNING_STATUS };
  const race = await startRace({ maxWorkers: ONE_SLOT, workerStatus: () => worker.status });
  await race.dispatch("a");
  await reportAndEndTurn(race, { state: "blocked", summary: "The registry is down." });
  assert.equal((await openStages(race.harness))[FIRST_TICKET_ID], "blocked");
  worker.status = TURN_ENDED_STATUS;
  const retried = await retry(race);
  assert.equal(isToolError(retried), false, textOf(retried));
  const sends = (
    race.harness.sdk.callsTo("threads.send") as [{ threadId: string; input: { text: string }[] }][]
  ).filter(([args]) => args.threadId === workerId(1));
  assert.deepEqual(
    sends.map(([args]) => args.input.map((part) => part.text).join("")),
    [RETRY_MESSAGE],
    "the idle worker was not told to try again",
  );
  assert.equal(race.harness.sdk.callsTo("threads.retry").length, 0, "a turn that ended ran again");
  assert.equal((await openStages(race.harness))[FIRST_TICKET_ID], "working");
}

async function retryRestartsTicketWhoseWorkerCouldNotStart(): Promise<void> {
  let refusals = 1;
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    spawnWorker: (_spawn, id): Promise<Spawned> => {
      if (refusals > 0) {
        refusals -= 1;
        return Promise.reject(new Error(SPAWN_FAILURE));
      }
      return Promise.resolve({ id, status: "starting" });
    },
  });
  await race.dispatch("a");
  assert.equal((await openStages(race.harness))[FIRST_TICKET_ID], "failed");
  const retried = await retry(race);
  assert.equal(isToolError(retried), false, textOf(retried));
  assert.equal(race.workerSpawns().length, 2, "the retry did not start a worker");
  const prompt = race.workerSpawns()[1]?.prompt ?? "";
  assert.equal(prompt.includes(FOLLOW_UP_MARK), false, "a retry put words in the user's mouth");
  assert.equal((await openStages(race.harness))[FIRST_TICKET_ID], "working");
}

async function retryWithGoneWorkerStartsNewOne(): Promise<void> {
  // The deleted worker is looked up once; every lookup after it is of the new worker.
  const worker: { status: string } = { status: RUNNING_STATUS };
  const race = await ticketWithFailedTurn({
    maxWorkers: ONE_SLOT,
    workerStatus: () => {
      const { status } = worker;
      worker.status = status === GONE_STATUS ? RUNNING_STATUS : status;
      return status;
    },
  });
  worker.status = GONE_STATUS;
  const retried = await retry(race);
  assert.equal(isToolError(retried), false, textOf(retried));
  assert.equal(race.workerSpawns().length, 2, "the retry did not replace the deleted worker");
  assert.equal(race.harness.sdk.callsTo("threads.retry").length, 0);
  const ticket = (await openTickets(race.harness))[FIRST_TICKET_ID];
  assert.equal(ticket?.stage, "working");
  assert.equal(ticket?.workerThreadId, workerId(2), "the ticket is at work with no new worker");
}

/**
 * After an outage the user retries many tickets at once. Each retry of a
 * ticket that still has its worker starts a turn at once, so it must hold
 * the worker limit like the queue does.
 */
async function retryNeverPassesTheWorkerLimit(): Promise<void> {
  const worker: { status: string } = { status: RUNNING_STATUS };
  const race = await startRace({ maxWorkers: ONE_SLOT, workerStatus: () => worker.status });
  await race.dispatch("a");
  await race.dispatch("b");
  worker.status = FAILED_STATUS;
  await failTurn(race, workerId(1));
  await failTurn(race, workerId(2));
  assert.deepEqual(await openStages(race.harness), {
    [FIRST_TICKET_ID]: "failed",
    [SECOND_TICKET_ID]: "failed",
  });
  assert.equal(isToolError(await retry(race)), false, "the first retry had a free slot");
  const second = await retry(race, SECOND_TICKET_ID);
  assert.ok(textOf(second).includes(LIMIT_REFUSAL), textOf(second));
  assert.deepEqual(await openStages(race.harness), {
    [FIRST_TICKET_ID]: "working",
    [SECOND_TICKET_ID]: "failed",
  });
  assert.equal(threadCalls(race.harness, "threads.retry", workerId(2)), 0);
}

/**
 * bb's provider-retry plugin queues its own rerun after a provider
 * failure, and bb then refuses a second one. The user must read that the
 * turn runs again by itself, not that the worker cannot be reached.
 */
async function retryIsRefusedWhileBbHoldsRerun(): Promise<void> {
  const race = await ticketWithFailedTurn({
    maxWorkers: SPARE_SLOTS,
    retryWorker: () => Promise.reject(Object.assign(new Error("HTTP 409"), RETRY_WAITING)),
  });
  const result = await retry(race);
  assert.ok(textOf(result).includes(WAITING_REFUSAL), textOf(result));
  assert.ok(textOf(result).includes(workerId(1)), "the answer does not name the worker to run now");
  assert.equal((await openStages(race.harness))[FIRST_TICKET_ID], "failed");
}

/** A rerun that bb accepts but holds back is still a started retry: the slot is taken. */
async function queuedRerunKeepsTheTicketAtWork(): Promise<void> {
  const race = await ticketWithFailedTurn({
    maxWorkers: SPARE_SLOTS,
    retryWorker: () => Promise.resolve(QUEUED_RERUN),
  });
  assert.equal(
    isToolError(await retry(race)),
    false,
    "a rerun that bb queued was reported as failed",
  );
  assert.equal((await openStages(race.harness))[FIRST_TICKET_ID], "working");
}

async function retryIsRefusedForTicketThatDidNotFail(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS });
  await race.dispatch("a");
  const lookups = race.harness.sdk.callsTo("threads.get").length;
  const running = await retry(race);
  assert.ok(textOf(running).includes(STAGE_REFUSAL), textOf(running));
  await reportAndEndTurn(race, READY_REPORT);
  const reviewed = await retry(race);
  assert.ok(textOf(reviewed).includes(STAGE_REFUSAL), textOf(reviewed));
  assert.equal((await openStages(race.harness))[FIRST_TICKET_ID], "ready");
  assert.equal(
    race.harness.sdk.callsTo("threads.get").length,
    lookups,
    "a refused retry looked up the worker",
  );
  assert.equal(race.harness.sdk.callsTo("threads.retry").length, 0);
  assert.equal(threadCalls(race.harness, "threads.send", workerId(1)), 0);
  const missing = await retry(race, SECOND_TICKET_ID);
  assert.equal(isToolError(missing), true, "a retry of an unknown ticket was accepted");
}

async function failedRetryLeavesTheTicketFailed(): Promise<void> {
  const race = await ticketWithFailedTurn({
    maxWorkers: ONE_SLOT,
    retryWorker: () => Promise.reject(new Error(SEND_FAILURE)),
  });
  const notices = orchestratorMessages(race.harness).length;
  assert.equal(isToolError(await retry(race)), true, "a retry that failed was reported as started");
  assert.equal(
    (await openStages(race.harness))[FIRST_TICKET_ID],
    "failed",
    "a retry that failed left the ticket at work with no turn running",
  );
  assert.equal(orchestratorMessages(race.harness).length, notices);
}

/**
 * The RPC goes through the same rule, and answers a refusal with words a
 * UI can show. The ticket list tells the UI when to offer the retry, so
 * its button shows only for a ticket that the rule accepts.
 */
async function retryByRpcAnswersWithTheReason(): Promise<void> {
  const race = await ticketWithFailedTurn({ maxWorkers: ONE_SLOT });
  const failed = await openTickets(race.harness);
  assert.equal(failed[FIRST_TICKET_ID]?.canRetry, true, "a failed ticket offers no retry");
  const started = await race.harness.callRpc("ticket_retry", { ticketId: FIRST_TICKET_ID });
  assert.deepEqual(started, { retried: true, reason: null });
  assert.equal(threadCalls(race.harness, "threads.retry", workerId(1)), 1);
  const atWork = await openTickets(race.harness);
  assert.equal(atWork[FIRST_TICKET_ID]?.canRetry, false, "a ticket at work offers a retry");
  const refused = (await race.harness.callRpc("ticket_retry", { ticketId: FIRST_TICKET_ID })) as {
    retried: boolean;
    reason: string | null;
  };
  assert.equal(refused.retried, false, "a ticket at work was tried again");
  assert.ok(refused.reason?.includes(STAGE_REFUSAL), String(refused.reason));
  assert.equal(threadCalls(race.harness, "threads.retry", workerId(1)), 1);
}

const RETRY: Step[] = [
  ["a retry runs a failed turn again", retryRunsFailedTurnAgain],
  ["a retry tells an idle worker to continue", retryTellsAnIdleWorkerToContinue],
  [
    "a retry restarts a ticket whose worker could not start",
    retryRestartsTicketWhoseWorkerCouldNotStart,
  ],
  ["a retry whose worker is gone starts a new worker", retryWithGoneWorkerStartsNewOne],
  ["a retry is refused for a ticket that did not fail", retryIsRefusedForTicketThatDidNotFail],
  ["a retry that cannot run leaves the ticket failed", failedRetryLeavesTheTicketFailed],
  ["a retry never passes the worker limit", retryNeverPassesTheWorkerLimit],
  ["a retry is refused while bb holds its own rerun", retryIsRefusedWhileBbHoldsRerun],
  ["a retry that bb queues keeps the ticket at work", queuedRerunKeepsTheTicketAtWork],
  ["a retry by RPC answers with the reason", retryByRpcAnswersWithTheReason],
];

function runRetry(): Promise<void> {
  return runSteps("retry", RETRY, disposeRaces);
}

export { runRetry };
