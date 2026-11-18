/**
 * Concurrency races found in review. They prove the worker limit holds
 * under parallel calls, a closed ticket stays closed, and no hidden worker
 * keeps running for a closed ticket, whichever call lands first.
 */

import assert from "node:assert/strict";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { TOOL_MESSAGE, TOOL_REPORT } from "../src/constants.ts";
import {
  disposeRaces,
  endTurn,
  held,
  ONE_SLOT,
  ORCHESTRATOR_ID,
  openStages,
  type Race,
  SPARE_SLOTS,
  type Spawned,
  startRace,
  workerId,
} from "./smoke-race-host.ts";
import {
  byName,
  FIRST_TICKET_ID,
  isToolError,
  runSteps,
  SECOND_TICKET_ID,
  type Step,
  textOf,
  waitUntil,
} from "./smoke-support.ts";

/** How often a worker thread was archived, which is how the plugin releases it. */
function releases(race: Race, threadId: string): number {
  return (race.harness.sdk.callsTo("threads.archive") as [{ threadId: string }][]).filter(
    ([args]) => args.threadId === threadId,
  ).length;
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

async function closeDuringFollowUpReleasesTheWorkerAgain(): Promise<void> {
  const send = held<unknown>();
  const race = await startRace({ maxWorkers: ONE_SLOT, sendToWorker: () => send.promise });
  await race.dispatch("a");
  await race.harness.callAgentTool(
    TOOL_REPORT,
    { state: "ready", summary: "Draft done." },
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
  await race.harness.callRpc("ticket_close", { ticketId: FIRST_TICKET_ID });
  const releasedByClose = releases(race, workerId(1));
  send.finish({});
  const result = await messaging;
  assert.equal(isToolError(result), false, textOf(result));
  assert.ok(
    releases(race, workerId(1)) > releasedByClose,
    "the follow-up woke the worker of a closed ticket and nothing stopped it",
  );
}

const RACES: Step[] = [
  ["parallel dispatches launch each ticket once", parallelDispatchesLaunchEachTicketOnce],
  ["parallel dispatches keep the worker limit", parallelDispatchesKeepTheLimit],
  ["a close racing a turn end stays closed", closeRacingTurnEndStaysClosed],
  ["a close during spawn releases the worker", closeDuringSpawnReleasesTheWorker],
  [
    "a close during a follow-up releases the worker again",
    closeDuringFollowUpReleasesTheWorkerAgain,
  ],
];

function runRaces(): Promise<void> {
  return runSteps("race", RACES, disposeRaces);
}

export { runRaces };
