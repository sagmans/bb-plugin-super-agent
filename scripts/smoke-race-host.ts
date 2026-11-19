/**
 * The fake bb host shared by the race and recovery smoke steps. Each step
 * builds its own host, so one broken guarantee cannot hide behind state
 * left by another step. Options let a step hold a spawn open, report a
 * worker status on lookup, or make a send fail, which is how the races
 * found in review are staged.
 */

import {
  createFakePluginHost,
  type FakePluginHarness,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin, { pluginWith } from "../server.ts";
import { STATE_KV_KEY, THREAD_NOT_FOUND_CODE, TOOL_DISPATCH } from "../src/constants.ts";
import {
  checkSpawnEnvironment,
  isWorkerSpawn,
  PLUGIN_ID,
  type SpawnArgs,
} from "./smoke-support.ts";

const ORCHESTRATOR_ID = "thr_race_orchestrator";
/** The thread that replaces an orchestrator bb no longer has. */
const REPLACEMENT_ORCHESTRATOR_ID = "thr_race_orchestrator_2";
/** Every orchestrator thread a step can create, so lookups and sends route by id, not by name. */
const ORCHESTRATOR_IDS = new Set([ORCHESTRATOR_ID, REPLACEMENT_ORCHESTRATOR_ID]);
const WORKER_ID_PREFIX = "thr_race_worker_";
const PROJECT_ID = "proj_race";
const PROJECT_NAME = "race";
const PERSONAL_PROJECT_ID = "proj_race_personal";
/** A remote makes workers use managed worktrees, so the races cover the spawn that must name a host. */
const PROJECT_REMOTE = "https://example.invalid/race.git";
/** The machine holding the project's checkout; a worker must run there. */
const PROJECT_HOST_ID = "host_race";
const PROJECT_PATH = "/race";
/** Worker limits: one slot forces queueing; spare slots let every dispatch start. */
const ONE_SLOT = 1;
const SPARE_SLOTS = 3;
/** What `threads.output` returns for a worker, so recovered summaries can be checked. */
const WORKER_FINAL_WORDS = "Finished the change and ran the tests.";
/** Worker statuses a lookup can report: mid-turn, turn ended, turn failed. */
const RUNNING_STATUS = "active";
const TURN_ENDED_STATUS = "idle";
const FAILED_STATUS = "error";
/** Not a bb status: the lookup fails the way bb answers for a deleted thread. */
const GONE_STATUS = "gone";
/** An archive so long ago that bb's undo window for it has passed. */
const ARCHIVED_LONG_AGO = 1;
/** Long enough to order two tries, short enough that a lost notice does not slow a run. */
const FAST_NOTICE_RETRY_MS = 2;

/** Every host a step started, so the runner can dispose them even after a failure. */
const liveHarnesses = new Set<FakePluginHarness>();

interface Spawned {
  id: string;
  status: string;
}
type Spawner = (args: SpawnArgs, workerId: string) => Promise<Spawned>;

interface RaceOptions {
  maxWorkers: number;
  /** How long one ticket operation waits for the one before it; a step shortens it to reach the refusal. */
  workerLockWaitMs?: number;
  spawnWorker?: Spawner;
  /** Status a worker thread reports on `threads.get`; read per call, so a step can change it. */
  workerStatus?: () => string;
  /** When the user archived the worker thread, as a lookup reports it; null: not archived. */
  workerArchivedAt?: () => number | null;
  /** How long an archive can be undone; real time, so a step that waits for it keeps it short. */
  archiveUndoGraceMs?: number;
  /** Plugin settings beside the worker limit, as the user stored them. */
  settings?: Record<string, unknown>;
  /** Answers sends to worker threads; a step can make it fail or hold it open. */
  sendToWorker?: () => Promise<unknown>;
  /** The newest events a worker thread holds, newest first; a step plants a provider's error here. */
  workerEvents?: () => unknown;
  /** Answers the rerun of a worker's failed turn; a step can make it fail. */
  retryWorker?: () => Promise<unknown>;
  /** The first wait between two tries of a notice; real time, so the hosts keep it short. */
  noticeRetryBaseMs?: number;
  /** Answers the unarchive that brings back a closed ticket's worker; a step can make it fail. */
  unarchiveWorker?: () => Promise<unknown>;
  /**
   * Makes an archive destroy the worker's workspace, as real bb does for a
   * managed worktree: the thread then reports `canRestoreEnvironment`
   * until a restore succeeds.
   */
  archiveDestroysWorkspace?: boolean;
  /** Answers the workspace restore of a resumed worker; a step can make it fail. */
  restoreWorkspace?: () => Promise<unknown>;
  /** Answers sends to the orchestrator (notices); a step can hold one open. */
  sendToOrchestrator?: () => Promise<unknown>;
  /** State the plugin finds in storage when it loads, as left by an earlier version. */
  storedState?: unknown;
  /** Status the orchestrator thread reports on lookup; read per call, like `workerStatus`. */
  orchestratorStatus?: () => string;
  /** Answers each orchestrator spawn after the first; a step can hold it open or refuse it. */
  respawnOrchestrator?: (args: SpawnArgs) => Promise<Spawned>;
  /** Name of the standard project, so a step can plant hostile text in it. */
  projectName?: string;
}

interface Race {
  harness: FakePluginHarness;
  /** Worker spawns, in call order. */
  workerSpawns: () => SpawnArgs[];
  /** Orchestrator spawns, in call order. */
  orchestratorSpawns: () => SpawnArgs[];
  dispatch: (title: string) => Promise<unknown>;
  /** A dispatch whose request and note the step chooses. */
  dispatchRequest: (fields: DispatchFields) => Promise<unknown>;
}

interface DispatchFields {
  title: string;
  request: string;
  note?: string;
}

const startedWorker: Spawner = (_spawn, id) => Promise.resolve({ id, status: "starting" });

const workerId = (index: number) => `${WORKER_ID_PREFIX}${index}`;

/** The error bb answers with for a thread it no longer has. */
function threadGoneError(): Error {
  return Object.assign(new Error("HTTP 404: Thread not found"), { code: THREAD_NOT_FOUND_CODE });
}

/** What a lookup needs to answer for one thread. */
interface Lookup {
  threadId: string;
  status: string;
  /** bb sets it for an unarchived thread whose workspace was destroyed. */
  canRestoreEnvironment: boolean;
  archivedAt: number | null;
}

/** A thread lookup as bb answers it for the given status. */
function lookup({ threadId, status, canRestoreEnvironment, archivedAt }: Lookup) {
  if (status === GONE_STATUS) {
    return Promise.reject(threadGoneError());
  }
  return Promise.resolve({
    id: threadId,
    status,
    archivedAt,
    deletedAt: null,
    canRestoreEnvironment,
  });
}

/**
 * The thread calls of the fake host. Every default answers as healthy bb
 * does; a step replaces only the call its race needs.
 */
function fakeThreads({
  spawnWorker = startedWorker,
  workerStatus = () => RUNNING_STATUS,
  workerArchivedAt = () => null,
  sendToWorker = () => Promise.resolve({}),
  workerEvents = () => [],
  retryWorker = () => Promise.resolve({}),
  unarchiveWorker = () => Promise.resolve({}),
  archiveDestroysWorkspace = false,
  restoreWorkspace = () => Promise.resolve({}),
  sendToOrchestrator = () => Promise.resolve({}),
  orchestratorStatus = () => TURN_ENDED_STATUS,
  respawnOrchestrator = () =>
    Promise.resolve({ id: REPLACEMENT_ORCHESTRATOR_ID, status: TURN_ENDED_STATUS }),
}: RaceOptions) {
  let workers = 0;
  let orchestrators = 0;
  /** Worker threads whose workspace an archive destroyed and no restore brought back yet. */
  const destroyedWorkspaces = new Set<string>();
  return {
    spawn: (args: SpawnArgs) => {
      checkSpawnEnvironment(args.environment);
      if (!isWorkerSpawn(args)) {
        orchestrators += 1;
        return orchestrators === 1
          ? { id: ORCHESTRATOR_ID, status: TURN_ENDED_STATUS }
          : respawnOrchestrator(args);
      }
      workers += 1;
      return spawnWorker(args, workerId(workers));
    },
    get: (args: { threadId: string }) =>
      lookup({
        threadId: args.threadId,
        status: ORCHESTRATOR_IDS.has(args.threadId) ? orchestratorStatus() : workerStatus(),
        canRestoreEnvironment: destroyedWorkspaces.has(args.threadId),
        archivedAt: ORCHESTRATOR_IDS.has(args.threadId) ? null : workerArchivedAt(),
      }),
    output: () => ({ output: WORKER_FINAL_WORDS }),
    events: { list: () => workerEvents() },
    send: (args: { threadId: string }) =>
      ORCHESTRATOR_IDS.has(args.threadId) ? sendToOrchestrator() : sendToWorker(),
    retry: () => retryWorker(),
    archive: (args: { threadId: string }) => {
      if (archiveDestroysWorkspace) {
        destroyedWorkspaces.add(args.threadId);
      }
      return {};
    },
    unarchive: () => unarchiveWorker(),
    restoreEnvironment: async (args: { threadId: string }) => {
      await restoreWorkspace();
      destroyedWorkspaces.delete(args.threadId);
      // bb answers before the workspace is ready; `wait` covers the rest.
      return { id: args.threadId, status: "starting" };
    },
    wait: (args: { threadId: string }) => ({ matched: true, threadId: args.threadId }),
    stop: () => ({}),
  };
}

/** A fresh plugin with its orchestrator already created, as after the chat first opens. */
async function startRace(options: RaceOptions): Promise<Race> {
  const { maxWorkers, workerLockWaitMs, storedState, projectName = PROJECT_NAME } = options;
  const { noticeRetryBaseMs = FAST_NOTICE_RETRY_MS, settings = {}, archiveUndoGraceMs } = options;
  const project = {
    id: PROJECT_ID,
    name: projectName,
    kind: "standard",
    gitRemoteUrl: PROJECT_REMOTE,
    sources: [{ type: "local_path", hostId: PROJECT_HOST_ID, path: PROJECT_PATH, isDefault: true }],
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: PLUGIN_ID,
    settings: { ...settings, maxConcurrentWorkers: maxWorkers },
    sdk: {
      projects: {
        list: () => [{ id: PERSONAL_PROJECT_ID, kind: "personal", sources: [] }, project],
        get: () => project,
      },
      threads: fakeThreads(options),
    },
  });
  liveHarnesses.add(harness);
  if (storedState !== undefined) {
    await bb.storage.kv.set(STATE_KV_KEY, storedState);
  }
  await pluginWith({ workerLockWaitMs, noticeRetryBaseMs, archiveUndoGraceMs })(bb);
  await harness.callRpc("ensure_orchestrator", null);
  const dispatchRequest = (fields: DispatchFields) =>
    harness.callAgentTool(
      TOOL_DISPATCH,
      { ...fields, projectId: PROJECT_ID },
      { threadId: ORCHESTRATOR_ID },
    );
  const spawns = () =>
    (harness.sdk.callsTo("threads.spawn") as [SpawnArgs][]).map(([args]) => args);
  return {
    harness,
    workerSpawns: () => spawns().filter(isWorkerSpawn),
    orchestratorSpawns: () => spawns().filter((args) => !isWorkerSpawn(args)),
    dispatch: (title) => dispatchRequest({ title, request: `Do ${title}.` }),
    dispatchRequest,
  };
}

/** Reloads the plugin as bb does after a restart or an update; the new host is tracked too. */
async function reload(race: Race): Promise<FakePluginHarness> {
  const { harness } = await race.harness.lifecycle.reload(plugin);
  liveHarnesses.add(harness);
  return harness;
}

/** Disposes every host the last step started; the step runner calls it after each step. */
async function disposeRaces(): Promise<void> {
  const harnesses = [...liveHarnesses];
  liveHarnesses.clear();
  await Promise.all(harnesses.map((harness) => harness.dispose()));
}

/** A worker's turn ends without a final message, as bb reports it. */
async function endTurn(harness: FakePluginHarness, threadId: string): Promise<void> {
  await harness.emitThreadEvent("thread.idle", {
    thread: makeThreadResponse({ id: threadId }),
    lastAssistantText: null,
  });
}

export {
  ARCHIVED_LONG_AGO,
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
  REPLACEMENT_ORCHESTRATOR_ID,
  RUNNING_STATUS,
  reload,
  SPARE_SLOTS,
  type Spawned,
  startRace,
  TURN_ENDED_STATUS,
  threadGoneError,
  WORKER_FINAL_WORDS,
  workerId,
};
