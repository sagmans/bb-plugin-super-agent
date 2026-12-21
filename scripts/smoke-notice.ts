/**
 * Notice delivery, as the dsh-superagent design asks: stored first, then
 * sent a bounded number of times. The steps prove that a failure in
 * passing costs no notice, and that a notice which stays lost costs
 * neither the result nor the worker slot.
 */

import assert from "node:assert/strict";
import { NOTICE_SEND_ATTEMPTS } from "../src/timing-constants.ts";
import { disposeRaces, ONE_SLOT, startRace, threadGoneError } from "./smoke-race-host.ts";
import { openStages, orchestratorMessages } from "./smoke-race-queries.ts";
import { FIRST_TICKET_ID, runSteps, SECOND_TICKET_ID, type Step } from "./smoke-support.ts";
import { DELIVERY, reportAndEndTurn } from "./smoke-ticket-steps.ts";

const SEND_FAILURE = "the server is restarting";
const READY_REPORT = { state: "ready", summary: "Toggle added.", delivery: DELIVERY };

async function noticeIsSentAgainAfterOneFailure(): Promise<void> {
  let failures = 1;
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    sendToOrchestrator: () => {
      if (failures > 0) {
        failures -= 1;
        return Promise.reject(new Error(SEND_FAILURE));
      }
      return Promise.resolve({});
    },
  });
  await race.dispatch("a");
  await reportAndEndTurn(race, READY_REPORT);
  const sent = orchestratorMessages(race.harness);
  assert.equal(sent.length, 2, "a notice that failed in passing was not sent again");
  assert.equal(sent[0], sent[1], "the second try sent another notice");
}

async function noticeStopsAfterItsAttempts(): Promise<void> {
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    sendToOrchestrator: () => Promise.reject(new Error(SEND_FAILURE)),
  });
  await race.dispatch("a");
  await race.dispatch("b");
  await reportAndEndTurn(race, READY_REPORT);
  assert.equal(orchestratorMessages(race.harness).length, NOTICE_SEND_ATTEMPTS);
  const stages = await openStages(race.harness);
  assert.equal(stages[FIRST_TICKET_ID], "ready", "a lost notice lost the result too");
  assert.equal(stages[SECOND_TICKET_ID], "working", "a lost notice kept the worker slot");
}

async function noticeToDeletedOrchestratorIsNotRetried(): Promise<void> {
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    sendToOrchestrator: () => Promise.reject(threadGoneError()),
  });
  await race.dispatch("a");
  await reportAndEndTurn(race, READY_REPORT);
  assert.equal(
    orchestratorMessages(race.harness).length,
    1,
    "a notice was sent again to an orchestrator that no longer exists",
  );
}

const NOTICE: Step[] = [
  ["a notice that fails in passing is sent again", noticeIsSentAgainAfterOneFailure],
  ["a notice stops after its attempts and loses no result", noticeStopsAfterItsAttempts],
  ["a notice to a deleted orchestrator is not sent again", noticeToDeletedOrchestratorIsNotRetried],
];

function runNotice(): Promise<void> {
  return runSteps("notice", NOTICE, disposeRaces);
}

export { runNotice };
