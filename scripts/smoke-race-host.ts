/**
 * The fake bb host shared by the race, recovery, and stateless router smoke
 * steps. Each step builds its own host so one broken guarantee cannot hide
 * behind state left by another step.
 */

import {
  createFakePluginHost,
  type FakePluginHarness,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { pluginWith } from "../server.ts";
import { STATE_KV_KEY, THREAD_NOT_FOUND_CODE, TOOL_DISPATCH } from "../src/constants.ts";
import type { CreateLinearIssueInput, LinearBridge } from "../src/linear-bridge.ts";
import type { CreateIssueDraft } from "../src/linear-sync.ts";
import type { LinearIssueState } from "../src/ticket-model.ts";
import type { CloneRequest, WorkerClones } from "../src/worker-clones.ts";
import { type FakeThreadsOptions, fakeThreads, type Spawned } from "./smoke-race-threads.ts";
import { isWorkerSpawn, PLUGIN_ID, type SpawnArgs } from "./smoke-support.ts";

const ORCHESTRATOR_ID = "thr_race_orchestrator";
const REPLACEMENT_ORCHESTRATOR_ID = "thr_race_orchestrator_2";
const ORCHESTRATOR_IDS = new Set([ORCHESTRATOR_ID, REPLACEMENT_ORCHESTRATOR_ID]);
const WORKER_ID_PREFIX = "thr_race_worker_";
const PROJECT_ID = "proj_race";
const PROJECT_NAME = "race";
const PERSONAL_PROJECT_ID = "proj_race_personal";
const PROJECT_REMOTE = "https://example.invalid/race.git";
const PROJECT_HOST_ID = "host_race";
const PROJECT_PATH = "/race";
/** Where the recording clones put a ticket's clone; no folder is ever made. */
const CLONE_ROOT = "/.clones/race";
const ONE_SLOT = 1;
const SPARE_SLOTS = 3;
const WORKER_FINAL_WORDS = "Finished the change and ran the tests.";
const RUNNING_STATUS = "active";
const TURN_ENDED_STATUS = "idle";
const FAILED_STATUS = "error";
const GONE_STATUS = "gone";
const ARCHIVED_LONG_AGO = 1;
const FAST_NOTICE_RETRY_MS = 2;

const liveHarnesses = new Set<FakePluginHarness>();

interface ExtraProject {
  id: string;
  name: string;
  path: string;
}

/** Recorded Linear bridge calls so smoke steps can verify CLI delegation offline. */
interface LinearCallLog {
  created: CreateLinearIssueInput[];
  bound: Array<{ threadId: string; issues: readonly string[] }>;
  added: Array<{ threadId: string; issues: readonly string[] }>;
  unlinked: Array<{ threadId: string; issues: readonly string[] }>;
  /** Every state read, in order, so a scenario can tell whether Accept looked at Linear. */
  stateReads: string[];
  /**
   * What each issue reads as; a scenario changes it to play the worker
   * moving an issue. An issue not listed cannot be read, as in an outage.
   */
  states: Map<string, LinearIssueState>;
}

/** Recorded clone calls, so a step can tell which ticket got a clone and which clone was checked for removal. */
interface CloneCallLog {
  ensured: CloneRequest[];
  retired: string[];
}

interface RaceOptions extends FakeThreadsOptions {
  maxWorkers: number;
  workerLockWaitMs?: number;
  archiveUndoGraceMs?: number;
  waitingWorkerGraceMs?: number;
  waitingWorkerMaxWaitMs?: number;
  waitingWorkerRecheckMs?: number;
  settings?: Record<string, unknown>;
  noticeRetryBaseMs?: number;
  noticeCoalesceMs?: number;
  contextCooldownMs?: number;
  storedState?: unknown;
  projectName?: string;
  extraProjects?: readonly ExtraProject[];
  linearBridge?: LinearBridge;
  /** The project is a plain folder with no git remote, so its tickets get no clone. */
  plainFolder?: boolean;
  /** Makes the next clone request fail with what it returns; nothing fails while it returns nothing. */
  cloneFailure?: () => Error | undefined;
  /** Optional canned sequence of issue ids returned by the default recording bridge. */
  createdIssueIds?: readonly (string | null)[];
}

interface DispatchFields {
  title: string;
  request: string;
  note?: string;
  issues?: readonly string[];
  createIssue?: CreateIssueDraft;
}

interface Race {
  harness: FakePluginHarness;
  linearCalls: LinearCallLog;
  cloneCalls: CloneCallLog;
  workerSpawns: () => SpawnArgs[];
  orchestratorSpawns: () => SpawnArgs[];
  dispatch: (title: string, threadId?: string) => Promise<unknown>;
  dispatchRequest: (fields: DispatchFields, threadId?: string) => Promise<unknown>;
}

/** In-memory Linear bridge so smoke runs never invoke the host's real `bb linear` CLI. */
function recordingLinearBridge(createdIssueIds: readonly (string | null)[] = []): {
  bridge: LinearBridge;
  calls: LinearCallLog;
} {
  const queue = [...createdIssueIds];
  const calls: LinearCallLog = {
    created: [],
    bound: [],
    added: [],
    unlinked: [],
    stateReads: [],
    states: new Map(),
  };
  const bridge: LinearBridge = {
    createIssue: (input) => {
      calls.created.push(input);
      return Promise.resolve(queue.length > 0 ? (queue.shift() ?? null) : null);
    },
    bindThread: (threadId, issues) => {
      calls.bound.push({ threadId, issues: [...issues] });
      return Promise.resolve();
    },
    addThreadIssues: (threadId, issues) => {
      calls.added.push({ threadId, issues: [...issues] });
      return Promise.resolve();
    },
    unlinkThread: (threadId, issues) => {
      calls.unlinked.push({ threadId, issues: [...issues] });
      return Promise.resolve();
    },
    issueState: (issue) => {
      calls.stateReads.push(issue);
      return Promise.resolve(calls.states.get(issue) ?? null);
    },
  };
  return { bridge, calls };
}

const clonePath = (ticketId: string) => `${CLONE_ROOT}/${ticketId}`;

/** In-memory clones, so the fake hosts need no git, no network and no real folder. */
function recordingClones(failure?: () => Error | undefined): {
  clones: WorkerClones;
  calls: CloneCallLog;
} {
  const calls: CloneCallLog = { ensured: [], retired: [] };
  const clones: WorkerClones = {
    ensure: (request) => {
      calls.ensured.push(request);
      const failed = failure?.();
      if (failed !== undefined) {
        return Promise.reject(failed);
      }
      return Promise.resolve(clonePath(request.ticketId));
    },
    retire: ({ ticketId }) => {
      calls.retired.push(ticketId);
      return Promise.resolve({ kind: "removed", path: clonePath(ticketId), tips: [] });
    },
  };
  return { clones, calls };
}

const workerId = (index: number) => `${WORKER_ID_PREFIX}${index}`;

function threadGoneError(): Error {
  return Object.assign(new Error("HTTP 404: Thread not found"), { code: THREAD_NOT_FOUND_CODE });
}

const THREAD_HOST_CONFIG = {
  orchestratorId: ORCHESTRATOR_ID,
  replacementOrchestratorId: REPLACEMENT_ORCHESTRATOR_ID,
  orchestratorIds: ORCHESTRATOR_IDS,
  workerId,
  runningStatus: RUNNING_STATUS,
  idleStatus: TURN_ENDED_STATUS,
  goneStatus: GONE_STATUS,
  workerFinalWords: WORKER_FINAL_WORDS,
  threadGoneError,
};

function buildProjects(
  projectName: string,
  extraProjects: readonly ExtraProject[],
  plainFolder: boolean,
) {
  const primary = {
    id: PROJECT_ID,
    name: projectName,
    kind: "standard",
    gitRemoteUrl: plainFolder ? null : PROJECT_REMOTE,
    sources: [{ type: "local_path", hostId: PROJECT_HOST_ID, path: PROJECT_PATH, isDefault: true }],
  };
  const extras = extraProjects.map((item) => ({
    id: item.id,
    name: item.name,
    kind: "standard",
    gitRemoteUrl: null,
    sources: [{ type: "local_path", hostId: PROJECT_HOST_ID, path: item.path, isDefault: true }],
  }));
  return {
    primary,
    all: [{ id: PERSONAL_PROJECT_ID, kind: "personal", sources: [] }, primary, ...extras],
  };
}

/** A fresh plugin with its orchestrator already created, as after the chat first opens. */
async function startRace(options: RaceOptions): Promise<Race> {
  const { primary, all } = buildProjects(
    options.projectName ?? PROJECT_NAME,
    options.extraProjects ?? [],
    options.plainFolder ?? false,
  );
  const { bb, harness } = createFakePluginHost({
    pluginId: PLUGIN_ID,
    settings: { ...options.settings, maxConcurrentWorkers: options.maxWorkers },
    sdk: {
      projects: { list: () => all, get: () => primary },
      ...fakeThreads(options, THREAD_HOST_CONFIG),
    },
  });
  liveHarnesses.add(harness);
  if (options.storedState !== undefined) {
    await bb.storage.kv.set(STATE_KV_KEY, options.storedState);
  }
  const recorded = recordingLinearBridge(options.createdIssueIds);
  const linearBridge = options.linearBridge ?? recorded.bridge;
  const cloned = recordingClones(options.cloneFailure);
  await pluginWith({
    workerLockWaitMs: options.workerLockWaitMs,
    noticeRetryBaseMs: options.noticeRetryBaseMs ?? FAST_NOTICE_RETRY_MS,
    noticeCoalesceMs: options.noticeCoalesceMs ?? 0,
    contextCooldownMs: options.contextCooldownMs,
    archiveUndoGraceMs: options.archiveUndoGraceMs,
    waitingWorkerGraceMs: options.waitingWorkerGraceMs,
    waitingWorkerMaxWaitMs: options.waitingWorkerMaxWaitMs,
    waitingWorkerRecheckMs: options.waitingWorkerRecheckMs,
    linearBridge,
    workerClones: cloned.clones,
  })(bb);
  await harness.callRpc("ensure_orchestrator", null);
  const dispatchRequest = (fields: DispatchFields, threadId = ORCHESTRATOR_ID) =>
    harness.callAgentTool(TOOL_DISPATCH, { ...fields, projectId: PROJECT_ID }, { threadId });
  const spawns = () =>
    (harness.sdk.callsTo("threads.spawn") as [SpawnArgs][]).map(([args]) => args);
  return {
    harness,
    linearCalls: recorded.calls,
    cloneCalls: cloned.calls,
    workerSpawns: () => spawns().filter(isWorkerSpawn),
    orchestratorSpawns: () => spawns().filter((args) => !isWorkerSpawn(args)),
    dispatch: (title, threadId) => dispatchRequest({ title, request: `Do ${title}.` }, threadId),
    dispatchRequest,
  };
}

async function reload(race: Race): Promise<FakePluginHarness> {
  const { harness } = await race.harness.lifecycle.reload(
    pluginWith({
      linearBridge: recordingLinearBridge().bridge,
      workerClones: recordingClones().clones,
    }),
  );
  liveHarnesses.add(harness);
  return harness;
}

async function disposeRaces(): Promise<void> {
  const harnesses = [...liveHarnesses];
  liveHarnesses.clear();
  await Promise.all(harnesses.map((harness) => harness.dispose()));
}

async function endTurn(harness: FakePluginHarness, threadId: string): Promise<void> {
  await harness.emitThreadEvent("thread.idle", {
    thread: makeThreadResponse({ id: threadId }),
    lastAssistantText: null,
  });
}

type RaceSpawned = Spawned;

export {
  ARCHIVED_LONG_AGO,
  clonePath,
  disposeRaces,
  endTurn,
  FAILED_STATUS,
  GONE_STATUS,
  ONE_SLOT,
  ORCHESTRATOR_ID,
  PROJECT_HOST_ID,
  PROJECT_ID,
  PROJECT_NAME,
  type Race,
  type RaceSpawned as Spawned,
  REPLACEMENT_ORCHESTRATOR_ID,
  RUNNING_STATUS,
  reload,
  SPARE_SLOTS,
  startRace,
  TURN_ENDED_STATUS,
  threadGoneError,
  WORKER_FINAL_WORDS,
  workerId,
};
