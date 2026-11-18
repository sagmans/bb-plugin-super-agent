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
import plugin, { type TicketView } from "../server.ts";
import { THREAD_NOT_FOUND_CODE, TOOL_DISPATCH } from "../src/constants.ts";
import { checkSpawnEnvironment, PLUGIN_ID, type SpawnEnvironment } from "./smoke-support.ts";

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

/** Every host a step started, so the runner can dispose them even after a failure. */
const liveHarnesses = new Set<FakePluginHarness>();

interface SpawnArgs {
  visibility?: string;
  environment?: SpawnEnvironment;
  title?: string;
  prompt?: string;
}
interface Spawned {
  id: string;
  status: string;
}
type Spawner = (args: SpawnArgs, workerId: string) => Promise<Spawned>;

interface RaceOptions {
  maxWorkers: number;
  spawnWorker?: Spawner;
  /** Status a worker thread reports on `threads.get`; read per call, so a step can change it. */
  workerStatus?: () => string;
  /** Answers sends to worker threads; a step can make it fail or hold it open. */
  sendToWorker?: () => Promise<unknown>;
  /** Status the orchestrator thread reports on lookup; read per call, like `workerStatus`. */
  orchestratorStatus?: () => string;
  /** Answers each orchestrator spawn after the first; a step can hold it open. */
  respawnOrchestrator?: () => Promise<Spawned>;
  /** Name of the standard project, so a step can plant hostile text in it. */
  projectName?: string;
}

interface Race {
  harness: FakePluginHarness;
  /** Hidden worker spawns, in call order. */
  workerSpawns: () => SpawnArgs[];
  dispatch: (title: string) => Promise<unknown>;
}

const startedWorker: Spawner = (_spawn, id) => Promise.resolve({ id, status: "starting" });

const workerId = (index: number) => `${WORKER_ID_PREFIX}${index}`;

/** The error bb answers with for a thread it no longer has. */
function threadGoneError(): Error {
  return Object.assign(new Error("HTTP 404: Thread not found"), { code: THREAD_NOT_FOUND_CODE });
}

/** A thread lookup as bb answers it for the given status. */
function lookup(threadId: string, status: string) {
  if (status === GONE_STATUS) {
    return Promise.reject(threadGoneError());
  }
  return Promise.resolve({ id: threadId, status, archivedAt: null, deletedAt: null });
}

/** A fresh plugin with its orchestrator already created, as after the page first opens. */
async function startRace({
  maxWorkers,
  spawnWorker = startedWorker,
  workerStatus = () => RUNNING_STATUS,
  sendToWorker = () => Promise.resolve({}),
  orchestratorStatus = () => TURN_ENDED_STATUS,
  respawnOrchestrator = () =>
    Promise.resolve({ id: REPLACEMENT_ORCHESTRATOR_ID, status: TURN_ENDED_STATUS }),
  projectName = PROJECT_NAME,
}: RaceOptions): Promise<Race> {
  let workers = 0;
  let orchestrators = 0;
  const project = {
    id: PROJECT_ID,
    name: projectName,
    kind: "standard",
    gitRemoteUrl: PROJECT_REMOTE,
    sources: [{ type: "local_path", hostId: PROJECT_HOST_ID, path: PROJECT_PATH, isDefault: true }],
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: PLUGIN_ID,
    settings: { maxConcurrentWorkers: maxWorkers },
    sdk: {
      projects: {
        list: () => [{ id: PERSONAL_PROJECT_ID, kind: "personal", sources: [] }, project],
        get: () => project,
      },
      threads: {
        spawn: (args: SpawnArgs) => {
          checkSpawnEnvironment(args.environment);
          if (args.visibility !== "hidden") {
            orchestrators += 1;
            return orchestrators === 1
              ? { id: ORCHESTRATOR_ID, status: TURN_ENDED_STATUS }
              : respawnOrchestrator();
          }
          workers += 1;
          return spawnWorker(args, workerId(workers));
        },
        get: (args: { threadId: string }) =>
          lookup(
            args.threadId,
            ORCHESTRATOR_IDS.has(args.threadId) ? orchestratorStatus() : workerStatus(),
          ),
        output: () => ({ output: WORKER_FINAL_WORDS }),
        send: (args: { threadId: string }) =>
          ORCHESTRATOR_IDS.has(args.threadId) ? {} : sendToWorker(),
        archive: () => ({}),
        stop: () => ({}),
      },
    },
  });
  liveHarnesses.add(harness);
  await plugin(bb);
  await harness.callRpc("ensure_orchestrator", null);
  return {
    harness,
    workerSpawns: () =>
      (harness.sdk.callsTo("threads.spawn") as [SpawnArgs][])
        .map(([args]) => args)
        .filter((args) => args.visibility === "hidden"),
    dispatch: (title) =>
      harness.callAgentTool(
        TOOL_DISPATCH,
        { title, brief: `Do ${title}.`, projectId: PROJECT_ID },
        { threadId: ORCHESTRATOR_ID },
      ),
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

/** Open tickets by id, as the page sees them. */
async function openTickets(harness: FakePluginHarness): Promise<Record<string, TicketView>> {
  const view = (await harness.callRpc("tickets_list", null)) as { tickets: TicketView[] };
  return Object.fromEntries(view.tickets.map((ticket) => [ticket.id, ticket]));
}

async function openStages(harness: FakePluginHarness): Promise<Record<string, string>> {
  const tickets = await openTickets(harness);
  return Object.fromEntries(Object.values(tickets).map((ticket) => [ticket.id, ticket.stage]));
}

/** A worker's turn ends without a final message, as bb reports it. */
async function endTurn(harness: FakePluginHarness, threadId: string): Promise<void> {
  await harness.emitThreadEvent("thread.idle", {
    thread: makeThreadResponse({ id: threadId }),
    lastAssistantText: null,
  });
}

/** Text of every message the plugin sent to the orchestrator. */
function orchestratorMessages(harness: FakePluginHarness): string[] {
  return (
    harness.sdk.callsTo("threads.send") as [{ threadId: string; input: { text: string }[] }][]
  )
    .filter(([args]) => args.threadId === ORCHESTRATOR_ID)
    .map(([args]) => args.input.map((part) => part.text).join("\n"));
}

/** A call that stays pending until the step lets it finish, to stage a race. */
function held<T>(): { promise: Promise<T>; finish: (value: T) => void } {
  let finish: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    finish = resolve;
  });
  return { promise, finish: (value) => finish(value) };
}

export {
  disposeRaces,
  endTurn,
  FAILED_STATUS,
  GONE_STATUS,
  held,
  ONE_SLOT,
  ORCHESTRATOR_ID,
  openStages,
  openTickets,
  orchestratorMessages,
  PROJECT_HOST_ID,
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
