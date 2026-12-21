/**
 * Linear-first dispatch, multi-issue identity, automatic BB thread binding,
 * and Linear-ID resolution across tools, RPC, and CLI. Every scenario uses the
 * offline recording Linear bridge so zero host CLI calls are spawned.
 */
import assert from "node:assert/strict";
import { makePluginAgentConfigurationContext } from "@get-bb/plugin-sdk/testing";
import { CLI_COMMAND_CLOSE, CLI_COMMAND_SHOW, CLI_JSON_FLAG } from "../src/cli-constants.ts";
import { ROLE_ORCHESTRATOR, TOOL_CLOSE, TOOL_DETAIL, TOOL_MESSAGE } from "../src/constants.ts";
import { parseCreatedIssueId } from "../src/linear-bridge.ts";
import {
  disposeRaces,
  ORCHESTRATOR_ID,
  PROJECT_ID,
  type Race,
  SPARE_SLOTS,
  startRace,
  workerId,
} from "./smoke-race-host.ts";
import { openTickets } from "./smoke-race-queries.ts";
import { earlierVersionState } from "./smoke-routing.ts";
import { FIRST_TICKET_ID, isToolError, runSteps, type Step, textOf } from "./smoke-support.ts";
import { ANSWER, DELIVERY, reportAndEndTurn } from "./smoke-ticket-steps.ts";

const TRACKING_ON = { linearTracking: true };
const ISSUE_ONE = "ASG-501";
const ISSUE_TWO = "ASG-502";
const ISSUE_SUB = "ASG-503";
const LINEAR_PROJECT = "bb-plugin-super-agent";
const PRIORITY_HIGH = 2;

async function orchestratorInstructionsOf(race: Race): Promise<string> {
  const config = await race.harness.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({
      thread: { id: ORCHESTRATOR_ID },
      pluginMetadata: { role: ROLE_ORCHESTRATOR },
    }),
  );
  return config.instructions ?? "";
}

async function orchestratorGetsLinearRulesOnlyWhenTracked(): Promise<void> {
  const onRace = await startRace({ maxWorkers: SPARE_SLOTS, settings: TRACKING_ON });
  const onText = await orchestratorInstructionsOf(onRace);
  assert.ok(onText.includes("createIssue"), "tracked orchestrator missed createIssue guidance");
  assert.ok(onText.includes("No Project"), "tracked orchestrator missed No Project rule");

  const offRace = await startRace({ maxWorkers: SPARE_SLOTS });
  const offText = await orchestratorInstructionsOf(offRace);
  assert.ok(
    !offText.includes("createIssue"),
    "untracked orchestrator received Linear dispatch rules",
  );
}

async function createIssueOnDispatchBindsWorkerAndSupportsNoProject(): Promise<void> {
  const race = await startRace({
    maxWorkers: SPARE_SLOTS,
    settings: TRACKING_ON,
    createdIssueIds: [ISSUE_ONE, ISSUE_TWO],
  });
  const first = await race.dispatchRequest({
    title: "Fix login redirect",
    request: "Fix the login redirect loop.",
    createIssue: {
      title: "Fix login redirect loop",
      description: "Redirect loop after callback.",
      linearProject: LINEAR_PROJECT,
      priority: PRIORITY_HIGH,
    },
  });
  assert.equal(isToolError(first), false, textOf(first));
  assert.ok(textOf(first).includes(ISSUE_ONE), "dispatch confirmation omitted Linear id");
  assert.equal(race.linearCalls.created.length, 1);
  assert.equal(race.linearCalls.created[0]?.bbProjectId, PROJECT_ID);
  assert.equal(race.linearCalls.created[0]?.linearProject, LINEAR_PROJECT);
  assert.equal(race.workerSpawns()[0]?.title, `${ISSUE_ONE}: Fix login redirect`);
  assert.ok(
    race.workerSpawns()[0]?.prompt?.includes(JSON.stringify(ISSUE_ONE)),
    "worker prompt omitted pre-attached Linear issue",
  );
  assert.deepEqual(race.linearCalls.bound[0], { threadId: workerId(1), issues: [ISSUE_ONE] });

  const second = await race.dispatchRequest({
    title: "Investigate loose task",
    request: "Audit workspace notes.",
    createIssue: { title: "Audit workspace notes", linearProject: null },
  });
  assert.equal(isToolError(second), false, textOf(second));
  assert.equal(race.linearCalls.created[1]?.linearProject, null);
  assert.equal(race.workerSpawns()[1]?.title, `${ISSUE_TWO}: Investigate loose task`);
  assert.deepEqual(race.linearCalls.bound[1], { threadId: workerId(2), issues: [ISSUE_TWO] });
}

async function dispatchWithoutIssuesMakesZeroLinearCalls(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS, settings: TRACKING_ON });
  const dispatched = await race.dispatchRequest({
    title: "Explain rebase",
    request: "What does git rebase --onto do?",
  });
  assert.equal(isToolError(dispatched), false, textOf(dispatched));
  assert.equal(race.linearCalls.created.length, 0);
  assert.equal(race.linearCalls.bound.length, 0);
  assert.equal(race.workerSpawns()[0]?.title, `${FIRST_TICKET_ID}: Explain rebase`);
  const ticket = (await openTickets(race.harness))[FIRST_TICKET_ID];
  assert.equal(ticket?.displayKey, FIRST_TICKET_ID);
  assert.deepEqual(ticket?.issues, []);
}

async function multiIssueTicketResolvesAcrossToolsAndCli(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS, settings: TRACKING_ON });
  const dispatched = await race.dispatchRequest({
    title: "Refactor auth",
    request: "Refactor session auth for both issues.",
    issues: [ISSUE_ONE, ISSUE_TWO],
  });
  assert.equal(isToolError(dispatched), false, textOf(dispatched));
  assert.equal(race.workerSpawns()[0]?.title, `${ISSUE_ONE} +1: Refactor auth`);
  assert.deepEqual(race.linearCalls.bound, [
    { threadId: workerId(1), issues: [ISSUE_ONE, ISSUE_TWO] },
  ]);

  const detail = await race.harness.callAgentTool(
    TOOL_DETAIL,
    { ticketId: ISSUE_TWO },
    { threadId: ORCHESTRATOR_ID },
  );
  assert.equal(isToolError(detail), false, textOf(detail));
  assert.ok(textOf(detail).includes(`${ISSUE_ONE} +1 (${FIRST_TICKET_ID})`));

  const cliShow = await race.harness.runCli([CLI_COMMAND_SHOW, ISSUE_TWO, CLI_JSON_FLAG]);
  assert.equal(cliShow.exitCode, 0);
  const shown = JSON.parse(String(cliShow.stdout)) as { displayKey: string; issues: string[] };
  assert.equal(shown.displayKey, `${ISSUE_ONE} +1`);
  assert.deepEqual(shown.issues, [ISSUE_ONE, ISSUE_TWO]);

  const messaged = await race.harness.callAgentTool(
    TOOL_MESSAGE,
    { ticketId: ISSUE_TWO, text: "Keep cookie names unchanged." },
    { threadId: ORCHESTRATOR_ID },
  );
  assert.equal(isToolError(messaged), false, textOf(messaged));

  const cliClose = await race.harness.runCli([CLI_COMMAND_CLOSE, ISSUE_ONE, CLI_JSON_FLAG]);
  assert.equal(cliClose.exitCode, 0);
  assert.deepEqual(race.linearCalls.unlinked, [
    { threadId: workerId(1), issues: [ISSUE_ONE, ISSUE_TWO] },
  ]);
}

async function ambiguousLinearIdFailsClosed(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS, settings: TRACKING_ON });
  await race.dispatchRequest({ title: "First", request: "Work A.", issues: [ISSUE_ONE] });
  await race.dispatchRequest({ title: "Second", request: "Work B.", issues: [ISSUE_ONE] });

  const ambiguous = await race.harness.callAgentTool(
    TOOL_CLOSE,
    { ticketId: ISSUE_ONE },
    { threadId: ORCHESTRATOR_ID },
  );
  assert.equal(isToolError(ambiguous), true, "ambiguous Linear id was not refused");
  assert.ok(textOf(ambiguous).includes(FIRST_TICKET_ID));

  const byInternal = await race.harness.callAgentTool(
    TOOL_CLOSE,
    { ticketId: FIRST_TICKET_ID },
    { threadId: ORCHESTRATOR_ID },
  );
  assert.equal(isToolError(byInternal), false, textOf(byInternal));
}

async function workerSubIssueAppendsAndBindsIncrementally(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS, settings: TRACKING_ON });
  await race.dispatchRequest({
    title: "Parent work",
    request: "Ship feature.",
    issues: [ISSUE_ONE],
  });
  await reportAndEndTurn(race, {
    state: "ready",
    summary: "Created sub-issue and finished.",
    delivery: DELIVERY,
    issues: [ISSUE_ONE, ISSUE_SUB],
  });
  const ticket = (await openTickets(race.harness))[FIRST_TICKET_ID];
  assert.equal(ticket?.displayKey, `${ISSUE_ONE} +1`);
  assert.deepEqual(ticket?.issues, [ISSUE_ONE, ISSUE_SUB]);
  assert.deepEqual(race.linearCalls.added, [{ threadId: workerId(1), issues: [ISSUE_SUB] }]);
}

async function resumeRebindsAndSelfCloseUnlinks(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS, settings: TRACKING_ON });
  await race.dispatchRequest({ title: "Tracked task", request: "Do work.", issues: [ISSUE_ONE] });
  await reportAndEndTurn(race, { state: "ready", summary: ANSWER });
  assert.deepEqual(race.linearCalls.unlinked, [{ threadId: workerId(1), issues: [ISSUE_ONE] }]);

  const resumed = await race.harness.callAgentTool(
    TOOL_MESSAGE,
    { ticketId: ISSUE_ONE, text: "One more follow-up." },
    { threadId: ORCHESTRATOR_ID },
  );
  assert.equal(isToolError(resumed), false, textOf(resumed));
  assert.equal(race.linearCalls.bound.length, 2, "resumed worker thread was not rebound");
  assert.deepEqual(race.linearCalls.bound[1], { threadId: workerId(1), issues: [ISSUE_ONE] });
}

async function createFailureDegradesAndValidationBlocksMisuse(): Promise<void> {
  assert.equal(parseCreatedIssueId("Created ASG-1394 — linear first"), "ASG-1394");
  assert.equal(parseCreatedIssueId("No issue here"), null);

  const race = await startRace({
    maxWorkers: SPARE_SLOTS,
    settings: TRACKING_ON,
    createdIssueIds: [null],
  });
  const degraded = await race.dispatchRequest({
    title: "Offline fallback",
    request: "Work while Linear is unreachable.",
    createIssue: { title: "Offline fallback" },
  });
  assert.equal(isToolError(degraded), false, textOf(degraded));
  assert.equal(race.workerSpawns()[0]?.title, `${FIRST_TICKET_ID}: Offline fallback`);

  const bothGiven = await race.dispatchRequest({
    title: "Duplicate guard",
    request: "Do not pass both.",
    issues: [ISSUE_ONE],
    createIssue: { title: "Duplicate" },
  });
  assert.equal(isToolError(bothGiven), true, "passing both issues and createIssue was accepted");

  const flagInjection = await race
    .dispatchRequest({ title: "Bad flag", request: "Test.", createIssue: { title: "--team HACK" } })
    .then(isToolError, () => true);
  assert.equal(flagInjection, true, "leading dash issue title was not rejected");

  const offRace = await startRace({ maxWorkers: SPARE_SLOTS, createdIssueIds: [ISSUE_ONE] });
  await offRace.dispatchRequest({
    title: "Untracked",
    request: "Ignore Linear when disabled.",
    createIssue: { title: "Should not create" },
  });
  assert.equal(offRace.linearCalls.created.length, 0);
}

async function legacySingleIssueMigratesToMultiIssueView(): Promise<void> {
  const race = await startRace({
    maxWorkers: SPARE_SLOTS,
    settings: TRACKING_ON,
    storedState: earlierVersionState({ issue: ISSUE_ONE }),
  });
  const cliShow = await race.harness.runCli([CLI_COMMAND_SHOW, ISSUE_ONE, CLI_JSON_FLAG]);
  assert.equal(cliShow.exitCode, 0);
  const shown = JSON.parse(String(cliShow.stdout)) as {
    id: string;
    displayKey: string;
    issue: string | null;
    issues: string[];
  };
  assert.deepEqual(shown, {
    ...shown,
    id: FIRST_TICKET_ID,
    displayKey: ISSUE_ONE,
    issue: ISSUE_ONE,
    issues: [ISSUE_ONE],
  });
}

const STEPS: readonly Step[] = [
  [
    "orchestrator gets Linear rules only when tracking is on",
    orchestratorGetsLinearRulesOnlyWhenTracked,
  ],
  [
    "createIssue creates, assigns project or No Project, and binds worker thread",
    createIssueOnDispatchBindsWorkerAndSupportsNoProject,
  ],
  [
    "dispatch without issues or createIssue makes zero Linear calls",
    dispatchWithoutIssuesMakesZeroLinearCalls,
  ],
  ["multi-issue ticket resolves across tools and CLI", multiIssueTicketResolvesAcrossToolsAndCli],
  ["ambiguous Linear id fails closed", ambiguousLinearIdFailsClosed],
  ["worker sub-issue appends and binds incrementally", workerSubIssueAppendsAndBindsIncrementally],
  ["self-close unlinks and resume rebinds worker thread", resumeRebindsAndSelfCloseUnlinks],
  [
    "create failure degrades cleanly and validation blocks misuse",
    createFailureDegradesAndValidationBlocksMisuse,
  ],
  ["legacy single-issue stored state migrates cleanly", legacySingleIssueMigratesToMultiIssueView],
];

function runLinearFirst(): Promise<void> {
  return runSteps("linear-first", STEPS, disposeRaces);
}

export { runLinearFirst };
