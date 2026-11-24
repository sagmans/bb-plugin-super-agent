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
import {
  ADVERTISED_DROPPED_KEYWORDS,
  ADVERTISED_TOOL_BUDGET_BYTES,
  LINEAR_PRIORITY_MAX,
  MAX_TITLE_LENGTH,
  ORCHESTRATOR_TOOLS,
  TOOL_DISPATCH,
  TOOL_REPORT,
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
const PROPERTIES_KEYWORD = "properties";
const CREATE_ISSUE_PARAMETERS = ["title", "description", "linearProject"] as const;
/** One character more than a ticket title may hold. */
const OVERLONG_TITLE = "x".repeat(MAX_TITLE_LENGTH + 1);
/** A team key the registered schema refuses: keys are upper case. */
const INVALID_TEAM_KEY = "not a key";
const VALID_TEAM_KEY = "ASG";

/**
 * The size Antigravity weighs when it decides whether to load a tool: the
 * UTF-8 JSON of the name, description and parameters, as it stores each tool.
 */
function advertisedSize(tool: AdvertisedTool): number {
  return Buffer.byteLength(
    JSON.stringify({
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    }),
  );
}

/** Every keyword in a schema; a property name is data and does not count. */
function keywordsOf(node: unknown): string[] {
  if (Array.isArray(node)) {
    return node.flatMap(keywordsOf);
  }
  if (typeof node !== "object" || node === null) {
    return [];
  }
  return Object.entries(node).flatMap(([keyword, value]) => [
    keyword,
    ...(keyword === PROPERTIES_KEYWORD
      ? Object.values(value as object).flatMap(keywordsOf)
      : keywordsOf(value)),
  ]);
}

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
  // A refused selection leaves a role with no tool, and the loop below would then prove nothing.
  assert.equal(orchestrator.length, ORCHESTRATOR_TOOLS.length);
  assert.equal(worker.length, WORKER_TOOLS.length);
  for (const tool of [...orchestrator, ...worker]) {
    const size = advertisedSize(tool);
    assert.ok(
      size <= ADVERTISED_TOOL_BUDGET_BYTES,
      `${tool.name} advertises ${size} bytes; the limit is ${ADVERTISED_TOOL_BUDGET_BYTES}`,
    );
    const keywords = new Set(keywordsOf(tool.inputSchema));
    for (const keyword of ADVERTISED_DROPPED_KEYWORDS) {
      assert.ok(!keywords.has(keyword), `${tool.name} still advertises ${keyword}`);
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
    createIssue: { title: "Track b", priority: LINEAR_PRIORITY_MAX, teamKey: VALID_TEAM_KEY },
  });
  assert.equal(isToolError(accepted), false, textOf(accepted));
  assert.equal(race.workerSpawns().length, 1);
}

/** A refusal that names the missing field, the model's only hint once the schema hides it. */
const NAMES_REQUEST = /request/u;
const NAMES_TITLE = /title/u;
const NAMES_SUMMARY = /summary/u;
const NAMES_STATE = /state/u;

/**
 * The tools that show every field as optional, because they fit the size
 * limit only that way. Kept by name: calling every tool with no input to
 * find them would run tools with side effects, such as archiving the chat.
 */
const TOOLS_WITHOUT_REQUIRED: readonly string[] = [TOOL_DISPATCH, TOOL_REPORT];

/**
 * Two tools hide their `required` lists from the model. The registered
 * schema must still refuse a call that leaves a required field out, or a
 * dispatch with no request would start a worker with nothing to do.
 */
async function requiredFieldsAreStillEnforced(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS });
  await race.dispatch("a");
  const advertised = [
    ...(await advertisedTools(race, ORCHESTRATOR_ID)),
    ...(await advertisedTools(race, workerId(1))),
  ];
  for (const name of TOOLS_WITHOUT_REQUIRED) {
    const tool = advertised.find((candidate) => candidate.name === name);
    assert.ok(tool, `${name} is not offered`);
    assert.ok(!keywordsOf(tool.inputSchema).includes("required"), `${name} still lists required`);
  }
  const spawned = race.workerSpawns().length;
  await assert.rejects(
    race.harness.callAgentTool(TOOL_DISPATCH, { title: "b" }, { threadId: ORCHESTRATOR_ID }),
    NAMES_REQUEST,
  );
  await assert.rejects(
    race.harness.callAgentTool(TOOL_DISPATCH, { request: "Do b." }, { threadId: ORCHESTRATOR_ID }),
    NAMES_TITLE,
  );
  assert.equal(race.workerSpawns().length, spawned);
  await assert.rejects(
    race.harness.callAgentTool(TOOL_REPORT, { state: "ready" }, { threadId: workerId(1) }),
    NAMES_SUMMARY,
  );
  await assert.rejects(
    race.harness.callAgentTool(TOOL_REPORT, { summary: "Done." }, { threadId: workerId(1) }),
    NAMES_STATE,
  );
  // A complete report still lands, so the refusals above came from the missing fields.
  const accepted = await race.harness.callAgentTool(
    TOOL_REPORT,
    { state: "ready", summary: "Done." },
    { threadId: workerId(1) },
  );
  assert.equal(isToolError(accepted), false, textOf(accepted));
}

const STEPS: readonly Step[] = [
  ["every tool fits the size a harness loads directly", everyToolFitsTheBudget],
  ["dispatch still offers every routing parameter", dispatchKeepsItsRoutingParameters],
  ["the registered schema still refuses bad input", validationStillRefusesBadInput],
  ["a hidden required field is still enforced", requiredFieldsAreStillEnforced],
];

function runAdvertised(): Promise<void> {
  return runSteps("advertised", STEPS, disposeRaces);
}

export { runAdvertised };
