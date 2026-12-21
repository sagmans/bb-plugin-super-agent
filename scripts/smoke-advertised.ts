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
  MAX_TITLE_LENGTH,
  ORCHESTRATOR_TOOLS,
  TOOL_DISPATCH,
  TOOL_REPORT,
  WORKER_TOOLS,
} from "../src/constants.ts";
import { LINEAR_PRIORITY_MAX } from "../src/linear-constants.ts";
import { type HiddenField, hiddenFields, inputWithout } from "./smoke-hidden-fields.ts";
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
/** Only the tracking rules ask for `createIssue`, so its hidden `title` is named only with them. */
const TRACKING_ON = { linearTracking: true };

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

/** A tool that hides required fields, the thread and instructions of its role, and those fields. */
interface HidingTool {
  name: string;
  threadId: string;
  instructions: string;
  hidden: HiddenField[];
}

/** Separates the field problems in the host's refusal of a call with invalid arguments. */
const REFUSAL_ITEM_SEPARATOR = /: |; /u;

/** Every tool, with its role's thread and instructions, that hides a required field. */
async function hidingTools(race: Race): Promise<HidingTool[]> {
  const registered = new Map(
    race.harness.registrations.agentTools.map((tool) => [tool.name, tool.inputSchema]),
  );
  const roles = await Promise.all(
    [ORCHESTRATOR_ID, workerId(1)].map(async (threadId) => {
      const config = await race.harness.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({ thread: { id: threadId } }),
      );
      const instructions = config.instructions ?? "";
      return config.tools.map((tool) => ({
        name: tool.name,
        threadId,
        instructions,
        hidden: hiddenFields(registered.get(tool.name), tool.inputSchema),
      }));
    }),
  );
  return roles.flat().filter((tool) => tool.hidden.length > 0);
}

/**
 * One instruction line names every part of the field's path, so a nested
 * field counts only where its parent is named too.
 */
function namesField(instructions: string, field: HiddenField): boolean {
  return instructions
    .split("\n")
    .some((line) => field.every((part) => line.includes(`\`${part}\``)));
}

/** The role's instructions name each hidden field, and a call without them is refused by name. */
async function assertNamedAndRefused(
  race: Race,
  { name, threadId, instructions, hidden }: HidingTool,
): Promise<void> {
  const refusal = await race.harness.callAgentTool(name, inputWithout(hidden), { threadId }).then(
    () => "",
    (cause: unknown) => String(cause),
  );
  const items = refusal.split(REFUSAL_ITEM_SEPARATOR);
  for (const field of hidden) {
    const path = field.join(".");
    assert.ok(namesField(instructions, field), `no instruction names ${name} ${path}`);
    assert.ok(items.includes(path), `${name} without ${path}: ${refusal}`);
  }
}

/**
 * Some tools fit the size limit only by showing every field as optional. For
 * each field such a tool hides, the instructions of the role that holds the
 * tool must name it, and the registered schema must refuse a call without it
 * by name: otherwise a dispatch with no request would start a worker with
 * nothing to do. Validation runs before the tool body, so these calls run
 * no side effect.
 */
async function hiddenRequiredFieldsAreNamedAndEnforced(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS, settings: TRACKING_ON });
  await race.dispatch("a");
  const hiding = await hidingTools(race);
  // A tripwire, not the source of the list: an empty result would mean the
  // comparison broke, and a new tool that hides fields gets a deliberate look.
  assert.deepEqual(
    hiding.map((tool) => tool.name).sort(byName),
    [TOOL_DISPATCH, TOOL_REPORT].sort(byName),
  );
  const spawned = race.workerSpawns().length;
  await Promise.all(hiding.map((tool) => assertNamedAndRefused(race, tool)));
  assert.equal(race.workerSpawns().length, spawned);
  // A complete report still lands, so the refusals above came from the missing fields.
  const accepted = await race.harness.callAgentTool(
    TOOL_REPORT,
    { state: "ready", summary: "Done." },
    { threadId: workerId(1) },
  );
  assert.equal(isToolError(accepted), false, textOf(accepted));
}

const STEPS: readonly Step[] = [
  ["every tool fits the advertised budget", everyToolFitsTheBudget],
  ["dispatch still offers every routing parameter", dispatchKeepsItsRoutingParameters],
  ["the registered schema still refuses bad input", validationStillRefusesBadInput],
  ["a hidden required field is named and enforced", hiddenRequiredFieldsAreNamedAndEnforced],
];

function runAdvertised(): Promise<void> {
  return runSteps("advertised", STEPS, disposeRaces);
}

export { runAdvertised };
