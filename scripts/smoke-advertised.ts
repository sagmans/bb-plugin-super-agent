/**
 * What each tool shows to the model. A harness can refuse to load a large
 * tool directly, and the model then cannot call it: Antigravity did that to
 * the dispatch tool, so a Super Agent thread there could start no worker.
 * These steps keep every tool under the size limit, prove that the smaller
 * schema loses no parameter the routing rules use, and prove that a call
 * still meets the full validation.
 */

import assert from "node:assert/strict";
import { makePluginAgentConfigurationContext } from "@get-bb/plugin-sdk/testing";
import { advertisedSize } from "../src/advertised-schema.ts";
import {
  ADVERTISED_DROPPED_KEYWORDS,
  ADVERTISED_TOOL_BUDGET_CHARS,
  DISPATCH_HIDDEN_PARAMETERS,
  LINEAR_PRIORITY_MAX,
  MAX_TITLE_LENGTH,
  ORCHESTRATOR_TOOLS,
  TOOL_DISPATCH,
  WORKER_TOOLS,
} from "../src/constants.ts";
import {
  disposeRaces,
  ORCHESTRATOR_ID,
  type Race,
  SPARE_SLOTS,
  startRace,
  workerId,
} from "./smoke-race-host.ts";
import { byName, isToolError, runSteps, type Step, textOf } from "./smoke-support.ts";

/** A tool as the fake host would send it to a provider. */
interface AdvertisedTool {
  name: string;
  description: string;
  inputSchema: unknown;
}

/** The parameters the orchestrator instructions tell the model to pass on a dispatch. */
const DISPATCH_PARAMETERS = [
  "title",
  "request",
  "note",
  "projectId",
  "newProjectName",
  "issues",
  "createIssue",
] as const;
const CREATE_ISSUE_PARAMETERS = ["title", "description", "linearProject"] as const;
/** One character more than a ticket title may hold. */
const OVERLONG_TITLE = "x".repeat(MAX_TITLE_LENGTH + 1);
/** A team key the registered schema refuses: keys are upper case. */
const INVALID_TEAM_KEY = "not a key";

async function advertisedTools(race: Race, threadId: string): Promise<AdvertisedTool[]> {
  const config = await race.harness.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({ thread: { id: threadId } }),
  );
  return config.tools;
}

function propertiesOf(schema: unknown): Record<string, unknown> {
  return (schema as { properties?: Record<string, unknown> }).properties ?? {};
}

async function everyToolFitsTheBudget(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS });
  await race.dispatch("a");
  const orchestrator = await advertisedTools(race, ORCHESTRATOR_ID);
  const worker = await advertisedTools(race, workerId(1));
  assert.equal(orchestrator.length, ORCHESTRATOR_TOOLS.length);
  assert.equal(worker.length, WORKER_TOOLS.length);
  for (const tool of [...orchestrator, ...worker]) {
    const size = advertisedSize(tool.description, tool.inputSchema);
    assert.ok(
      size <= ADVERTISED_TOOL_BUDGET_CHARS,
      `${tool.name} advertises ${size} characters; the limit is ${ADVERTISED_TOOL_BUDGET_CHARS}`,
    );
    const text = JSON.stringify(tool.inputSchema);
    for (const keyword of ADVERTISED_DROPPED_KEYWORDS) {
      assert.ok(!text.includes(`"${keyword}":`), `${tool.name} still advertises ${keyword}`);
    }
  }
}

async function dispatchKeepsItsRoutingParameters(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS });
  const tools = await advertisedTools(race, ORCHESTRATOR_ID);
  const dispatch = tools.find((tool) => tool.name === TOOL_DISPATCH);
  assert.ok(dispatch, "dispatch is not offered to the orchestrator");
  const properties = propertiesOf(dispatch.inputSchema);
  assert.deepEqual(Object.keys(properties).sort(byName), [...DISPATCH_PARAMETERS].sort(byName));
  const createIssue = propertiesOf(properties.createIssue);
  assert.deepEqual(
    Object.keys(createIssue).sort(byName),
    [...CREATE_ISSUE_PARAMETERS].sort(byName),
  );
  // The union with null is gone, so the model sees one plain type.
  assert.deepEqual(createIssue.linearProject, { type: "string" });
  assert.equal(DISPATCH_HIDDEN_PARAMETERS.length > 0, true);
}

async function validationStillRefusesBadInput(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS });
  // The advertised schema names neither limit, so only the registered schema can refuse these.
  await assert.rejects(race.dispatchRequest({ title: OVERLONG_TITLE, request: "Do it." }));
  await assert.rejects(
    race.dispatchRequest({
      title: "a",
      request: "Do a.",
      createIssue: { title: "Track a", teamKey: INVALID_TEAM_KEY },
    }),
  );
  assert.equal(race.workerSpawns().length, 0);
  // A hidden parameter is still accepted when a caller knows it.
  const accepted = await race.dispatchRequest({
    title: "b",
    request: "Do b.",
    createIssue: { title: "Track b", priority: LINEAR_PRIORITY_MAX, teamKey: "ASG" },
  });
  assert.equal(isToolError(accepted), false, textOf(accepted));
  assert.equal(race.workerSpawns().length, 1);
}

const STEPS: readonly Step[] = [
  ["every tool fits the size a harness loads directly", everyToolFitsTheBudget],
  ["dispatch still offers every routing parameter", dispatchKeepsItsRoutingParameters],
  ["the registered schema still refuses bad input", validationStillRefusesBadInput],
];

function runAdvertised(): Promise<void> {
  return runSteps("advertised", STEPS, disposeRaces);
}

export { runAdvertised };
