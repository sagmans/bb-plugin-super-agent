/**
 * Notice coalescing, inbox-only zero-turn delivery, and non-blocking queue
 * draining scenarios. Proves that concurrent worker completions fold into
 * one orchestrator digest without delaying worker slot reuse.
 */

import assert from "node:assert/strict";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { TOOL_REPORT } from "../src/constants.ts";
import {
  disposeRaces,
  endTurn,
  ONE_SLOT,
  ORCHESTRATOR_ID,
  SPARE_SLOTS,
  startRace,
  workerId,
} from "./smoke-race-host.ts";
import { openStages, orchestratorMessages } from "./smoke-race-queries.ts";
import {
  FIRST_TICKET_ID,
  held,
  pause,
  runSteps,
  SECOND_TICKET_ID,
  type Step,
  waitUntil,
} from "./smoke-support.ts";
import { DELIVERY, reportAndEndTurn } from "./smoke-ticket-steps.ts";

const BURST_WINDOW_MS = 35;
const BURST_SETTLE_MS = 80;
const THIRD_WORKER_INDEX = 3;
const THIRD_TICKET_ID = "T-3";

async function activeOrchestratorCoalescesBurstIntoOneDigest(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS, noticeCoalesceMs: BURST_WINDOW_MS });
  await race.dispatch("First");
  await race.dispatch("Second");
  await race.dispatch("Third");
  await race.harness.emitThreadEvent("thread.active", {
    thread: makeThreadResponse({ id: ORCHESTRATOR_ID }),
  });
  await reportAndEndTurn(
    race,
    { state: "ready", summary: "One.", delivery: DELIVERY },
    workerId(1),
  );
  await reportAndEndTurn(
    race,
    { state: "ready", summary: "Two.", delivery: DELIVERY },
    workerId(2),
  );
  await reportAndEndTurn(
    race,
    { state: "question", summary: "Need input.", question: "Which region?" },
    workerId(THIRD_WORKER_INDEX),
  );
  assert.equal(
    orchestratorMessages(race.harness).length,
    0,
    "notices interrupted an active orchestrator turn",
  );
  await endTurn(race.harness, ORCHESTRATOR_ID);
  await waitUntil(() => orchestratorMessages(race.harness).length === 1, "coalesced digest send");
  await pause(BURST_SETTLE_MS);
  const sent = orchestratorMessages(race.harness);
  assert.equal(sent.length, 1, `expected 1 batched digest, got ${sent.length}`);
  assert.ok(sent[0]?.includes("3 ticket updates"), "digest header missing ticket count");
  assert.ok(
    sent[0]?.includes(FIRST_TICKET_ID) &&
      sent[0]?.includes(SECOND_TICKET_ID) &&
      sent[0]?.includes(THIRD_TICKET_ID),
    "batched digest missed one of the three tickets",
  );
}

async function burstWindowFoldsFollowOnCompletions(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS, noticeCoalesceMs: BURST_WINDOW_MS });
  await race.dispatch("First");
  await race.dispatch("Second");
  await race.dispatch("Third");
  // First delivers immediately (leading edge); second and third coalesce into one digest.
  await reportAndEndTurn(
    race,
    { state: "ready", summary: "One.", delivery: DELIVERY },
    workerId(1),
  );
  await reportAndEndTurn(
    race,
    { state: "ready", summary: "Two.", delivery: DELIVERY },
    workerId(2),
  );
  await reportAndEndTurn(
    race,
    { state: "ready", summary: "Three.", delivery: DELIVERY },
    workerId(THIRD_WORKER_INDEX),
  );
  // Real time passes for the burst timer to fire and flush the folded updates.
  await pause(BURST_SETTLE_MS);
  const sent = orchestratorMessages(race.harness);
  assert.equal(sent.length, 2, `expected 1 leading + 1 batched digest, got ${sent.length}`);
  assert.ok(sent[1]?.includes("2 ticket updates"), "trailing batch did not fold 2 completions");
}

async function inboxOnlyModeSendsZeroChatNotices(): Promise<void> {
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    settings: { orchestratorNoticeMode: "inbox-only" },
  });
  await race.dispatch("Silent task");
  await race.dispatch("Queued task");
  await reportAndEndTurn(race, { state: "ready", summary: "Done.", delivery: DELIVERY });
  assert.deepEqual(
    orchestratorMessages(race.harness),
    [],
    "inbox-only mode sent a chat notice to the orchestrator",
  );
  assert.equal(
    (await openStages(race.harness))[SECOND_TICKET_ID],
    "working",
    "inbox-only mode did not drain the next queued ticket",
  );
}

async function slowNoticeDoesNotDelayQueueDrain(): Promise<void> {
  const notice = held<unknown>();
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    sendToOrchestrator: () => notice.promise,
  });
  await race.dispatch("First");
  await race.dispatch("Second");
  await race.harness.callAgentTool(
    TOOL_REPORT,
    { state: "ready", summary: "Done.", delivery: DELIVERY },
    { threadId: workerId(1) },
  );
  const ending = endTurn(race.harness, workerId(1));
  await waitUntil(
    async () => (await openStages(race.harness))[SECOND_TICKET_ID] === "working",
    "queued ticket to launch while notice is still in flight",
  );
  notice.finish({});
  await ending;
}

const STEPS: readonly Step[] = [
  [
    "active orchestrator buffers burst notices into one digest on idle",
    activeOrchestratorCoalescesBurstIntoOneDigest,
  ],
  ["burst window folds follow-on completions into one digest", burstWindowFoldsFollowOnCompletions],
  [
    "inbox-only mode sends zero chat notices and still drains queue",
    inboxOnlyModeSendsZeroChatNotices,
  ],
  ["slow notice delivery does not delay draining queued tickets", slowNoticeDoesNotDelayQueueDrain],
];

function runCoalesce(): Promise<void> {
  return runSteps("coalesce", STEPS, disposeRaces);
}

export { runCoalesce };
