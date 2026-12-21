/**
 * The user journey that was dogfooded by hand: open the chat, dispatch a
 * task into a new project, let the worker ask a question, answer it, and
 * close the ticket. It also checks the trust boundaries that must never
 * regress: other threads get no tools, non-orchestrator calls are refused,
 * and a path-traversal project name never touches the filesystem.
 *
 * Only `bb.sdk` is faked. Folder creation and the host probe use the real
 * filesystem inside a temporary root, because those paths broke in
 * dogfooding and a pure stub would hide that class of bug.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createFakePluginHost,
  type FakePluginHarness,
  type FakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import { CLI_COMMAND_STATUS, CLI_JSON_FLAG } from "../src/cli-constants.ts";
import {
  CONNECTED_HOST_STATUS,
  NOTICE_TAG_LABEL,
  ORCHESTRATOR_TOOLS,
  ROLE_WORKER,
  SESSION_VISIBILITY_HIDDEN,
  TOOL_DISPATCH,
  TOOL_MESSAGE,
  TOOL_REPORT,
  WORKER_TOOLS,
  WORKSPACE_UNMANAGED,
} from "../src/constants.ts";
import {
  byName,
  checkSpawnEnvironment,
  FIRST_TICKET_ID,
  isToolError,
  isWorkerSpawn,
  PLUGIN_ID,
  runSteps,
  type SpawnEnvironment,
  type SpawnRole,
  textOf,
} from "./smoke-support.ts";

/** Fixed fake identities; their values only need to be distinct. */
const ORCHESTRATOR_ID = "thr_smoke_orchestrator";
const WORKER_ID = "thr_smoke_worker";
const OTHER_THREAD_ID = "thr_smoke_other";
const PERSONAL_PROJECT_ID = "proj_smoke_personal";
const NEW_PROJECT_ID = "proj_smoke_new";
const LOCAL_HOST_ID = "host_smoke_local";
const REMOTE_HOST_ID = "host_smoke_remote";
const NEW_PROJECT_NAME = "smoke-notes";
const TRAVERSAL_NAME = "../escape";
const TEMP_PREFIX = "super-agent-smoke-";
/**
 * The mode with the least access that bb has. Written out here, not read
 * from the plugin's constant, so a change of that constant fails the step.
 */
const MOST_RESTRICTED_MODE = "accept-edits";

/** The spawn fields the journey checks: where a thread shows, and what it may do. */
interface SpawnedThread extends SpawnRole {
  environment: SpawnEnvironment;
  visibility?: string;
  parentThreadId?: string;
  pinned?: boolean;
  permissionMode?: string;
}

/** Shared state for the steps; each step reads only what it checks. */
interface Scenario {
  harness: FakePluginHarness;
  root: string;
  projectPath: string;
}

/**
 * Fakes only bb's own API. The two hosts make the probe meaningful: only
 * the local one can see folders the plugin creates on this machine.
 */
function createHost(root: string, projectPath: string): FakePluginHost {
  return createFakePluginHost({
    pluginId: PLUGIN_ID,
    settings: { newProjectRoot: root },
    sdk: {
      projects: {
        list: (args?: { includePersonal?: boolean }) =>
          args?.includePersonal ? [{ id: PERSONAL_PROJECT_ID, kind: "personal", sources: [] }] : [],
        get: () => ({
          id: NEW_PROJECT_ID,
          name: NEW_PROJECT_NAME,
          kind: "standard",
          gitRemoteUrl: null,
          sources: [
            { type: "local_path", hostId: LOCAL_HOST_ID, path: projectPath, isDefault: true },
          ],
        }),
        create: () => ({ id: NEW_PROJECT_ID, name: NEW_PROJECT_NAME }),
      },
      hosts: {
        list: () => [
          { id: LOCAL_HOST_ID, status: CONNECTED_HOST_STATUS },
          { id: REMOTE_HOST_ID, status: CONNECTED_HOST_STATUS },
        ],
        pathsExist: (args: { hostId: string; paths: string[] }) => ({
          existence: Object.fromEntries(
            args.paths.map((path) => [path, args.hostId === LOCAL_HOST_ID && existsSync(path)]),
          ),
        }),
      },
      threads: {
        spawn: (args: SpawnRole & { environment?: SpawnEnvironment }) => {
          checkSpawnEnvironment(args.environment);
          return {
            id: isWorkerSpawn(args) ? WORKER_ID : ORCHESTRATOR_ID,
            status: "starting",
          };
        },
        get: () => ({ id: ORCHESTRATOR_ID, archivedAt: null, deletedAt: null }),
        send: () => ({}),
        archive: () => ({}),
        stop: () => ({}),
      },
    },
  });
}

async function openingTheChatCreatesOneOrchestrator({ harness }: Scenario): Promise<void> {
  const first = (await harness.callRpc("ensure_orchestrator", null)) as { threadId: string };
  const second = (await harness.callRpc("ensure_orchestrator", null)) as { threadId: string };
  assert.equal(first.threadId, ORCHESTRATOR_ID);
  assert.equal(second.threadId, ORCHESTRATOR_ID);
  assert.equal(harness.sdk.callsTo("threads.spawn").length, 1);
}

async function toolsFollowRoles({ harness }: Scenario): Promise<void> {
  const toolNames = async (id: string, metadata: Record<string, string> = {}) => {
    const config = await harness.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ thread: { id }, pluginMetadata: metadata }),
    );
    return config.tools.map((tool: { name: string }) => tool.name).sort(byName);
  };
  assert.deepEqual(await toolNames(ORCHESTRATOR_ID), [...ORCHESTRATOR_TOOLS].sort(byName));
  assert.deepEqual(await toolNames(OTHER_THREAD_ID), []);
  assert.deepEqual(
    await toolNames(OTHER_THREAD_ID, { role: ROLE_WORKER }),
    [...WORKER_TOOLS].sort(byName),
  );
}

async function nonOrchestratorCannotDispatch({ harness }: Scenario): Promise<void> {
  const result = await harness.callAgentTool(
    TOOL_DISPATCH,
    { title: "x", request: "x", newProjectName: NEW_PROJECT_NAME },
    { threadId: OTHER_THREAD_ID },
  );
  assert.equal(isToolError(result), true);
  assert.equal(harness.sdk.callsTo("projects.create").length, 0);
}

/**
 * The name is refused by the tool's input schema (the fake host throws, bb
 * returns it to the agent) or, as a second line, by the project code.
 * Either refusal passes; a folder or project outside the root never does.
 */
async function traversalNameIsRefused({ harness, root }: Scenario): Promise<void> {
  const refused = await harness
    .callAgentTool(
      TOOL_DISPATCH,
      { title: "x", request: "x", newProjectName: TRAVERSAL_NAME },
      { threadId: ORCHESTRATOR_ID },
    )
    .then(isToolError, () => true);
  assert.equal(refused, true);
  assert.equal(existsSync(join(root, TRAVERSAL_NAME)), false);
  assert.equal(harness.sdk.callsTo("projects.create").length, 0);
}

async function dispatchCreatesProjectAndVisibleWorker({
  harness,
  projectPath,
}: Scenario): Promise<void> {
  const result = await harness.callAgentTool(
    TOOL_DISPATCH,
    {
      title: "Write notes",
      request: "Ask which language, then write it.",
      newProjectName: NEW_PROJECT_NAME,
    },
    { threadId: ORCHESTRATOR_ID },
  );
  assert.equal(isToolError(result), false, textOf(result));
  assert.ok(existsSync(projectPath), "project folder was not created");
  const [createArgs] = harness.sdk.callsTo("projects.create")[0] as [
    { source: { hostId: string } },
  ];
  assert.equal(createArgs.source.hostId, LOCAL_HOST_ID);
  const spawns = harness.sdk.callsTo("threads.spawn") as [SpawnedThread][];
  const worker = spawns.at(-1)?.[0];
  assert.equal(worker?.environment.workspace?.type, WORKSPACE_UNMANAGED);
  // A worker is a regular thread of its project: the user must find it
  // in bb's thread list, and bb must not nest it under the chat.
  assert.equal(worker?.visibility, undefined, "the worker is hidden from the thread list");
  assert.equal(worker?.parentThreadId, undefined, "the worker is nested under another thread");
  const orchestrator = spawns.find(([args]) => !isWorkerSpawn(args))?.[0];
  assert.equal(
    orchestrator?.visibility,
    SESSION_VISIBILITY_HIDDEN,
    "the Super Agent chat was not hidden from bb's main thread list",
  );
  assert.equal(
    orchestrator?.pinned,
    undefined,
    "a hidden Super Agent chat should not be pinned in the main thread list",
  );
  assert.equal(
    orchestrator?.permissionMode,
    MOST_RESTRICTED_MODE,
    "the Super Agent chat does not start in bb's most restricted mode",
  );
}

async function questionBecomesNotice({ harness }: Scenario): Promise<void> {
  const report = await harness.callAgentTool(
    TOOL_REPORT,
    { state: "question", summary: "Waiting for the language.", question: "Which language?" },
    { threadId: WORKER_ID },
  );
  assert.equal(isToolError(report), false, textOf(report));
  const { errors } = await harness.emitThreadEvent("thread.idle", {
    thread: makeThreadResponse({ id: WORKER_ID }),
    lastAssistantText: null,
  });
  assert.deepEqual(errors, []);
  const view = (await harness.callRpc("tickets_list", null)) as {
    tickets: { stage: string; needsPerson: boolean }[];
  };
  assert.equal(view.tickets[0]?.stage, "needs-answer");
  assert.equal(view.tickets[0]?.needsPerson, true);
  const sends = harness.sdk.callsTo("threads.send") as [{ threadId: string }][];
  assert.ok(
    sends.some(
      ([args]) =>
        args.threadId === ORCHESTRATOR_ID && JSON.stringify(args).includes(NOTICE_TAG_LABEL),
    ),
    "no notice reached the orchestrator",
  );
}

async function answerThenClose({ harness }: Scenario): Promise<void> {
  const answer = await harness.callAgentTool(
    TOOL_MESSAGE,
    { ticketId: FIRST_TICKET_ID, text: "Turkish." },
    { threadId: ORCHESTRATOR_ID },
  );
  assert.equal(isToolError(answer), false, textOf(answer));
  const sends = harness.sdk.callsTo("threads.send") as [{ threadId: string }][];
  assert.ok(
    sends.some(([args]) => args.threadId === WORKER_ID),
    "answer not sent to worker",
  );
  assert.deepEqual(await harness.callRpc("ticket_close", { ticketId: FIRST_TICKET_ID }), {
    closed: true,
    accepted: false,
  });
  const status = await harness.runCli([CLI_COMMAND_STATUS, CLI_JSON_FLAG]);
  assert.equal(status.exitCode, 0);
  assert.deepEqual(JSON.parse(String(status.stdout)).tickets, []);
}

/** Runs the journey in one host; later steps build on the ticket earlier steps create. */
async function runJourney(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), TEMP_PREFIX));
  const projectPath = join(root, NEW_PROJECT_NAME);
  const { bb, harness } = createHost(root, projectPath);
  const scenario: Scenario = { harness, root, projectPath };
  const step =
    (run: (state: Scenario) => Promise<void>): (() => Promise<void>) =>
    () =>
      run(scenario);
  try {
    await plugin(bb);
    await runSteps("journey", [
      ["opening the chat creates one orchestrator", step(openingTheChatCreatesOneOrchestrator)],
      ["tools are selected per role; other threads get none", step(toolsFollowRoles)],
      ["a non-orchestrator thread cannot dispatch", step(nonOrchestratorCannotDispatch)],
      [
        "a traversal project name is refused before any folder exists",
        step(traversalNameIsRefused),
      ],
      [
        "dispatch creates the project on the probed host and a visible worker",
        step(dispatchCreatesProjectAndVisibleWorker),
      ],
      ["a worker question becomes a notice and a Needs-you ticket", step(questionBecomesNotice)],
      ["the answer reaches the worker; close clears the ticket", step(answerThenClose)],
    ]);
  } finally {
    await harness.dispose();
    // The root is this run's own mkdtemp folder, never a shared path.
    await rm(root, { recursive: true, force: true });
  }
}

export { runJourney };
