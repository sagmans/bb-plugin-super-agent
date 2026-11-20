/**
 * Fake `bb.sdk.threads` builder used by `smoke-race-host.ts`. Kept in a
 * sibling module so the race host stays concise without barrel re-exports.
 */

import { checkSpawnEnvironment, isWorkerSpawn, type SpawnArgs } from "./smoke-support.ts";

interface Spawned {
  id: string;
  status: string;
}
type Spawner = (args: SpawnArgs, workerId: string) => Promise<Spawned>;

interface FakeThreadsOptions {
  spawnWorker?: Spawner;
  workerStatus?: () => string;
  workerArchivedAt?: () => number | null;
  sendToWorker?: () => Promise<unknown>;
  workerEvents?: () => unknown;
  retryWorker?: () => Promise<unknown>;
  unarchiveWorker?: () => Promise<unknown>;
  unarchiveOrchestrator?: () => Promise<unknown>;
  archiveDestroysWorkspace?: boolean;
  restoreWorkspace?: () => Promise<unknown>;
  sendToOrchestrator?: () => Promise<unknown>;
  /** Runs while bb archives a Super Agent thread, to stage what happens in that time. */
  archiveOrchestrator?: () => Promise<unknown>;
  orchestratorStatus?: () => string;
  orchestratorContext?: () => unknown;
  respawnOrchestrator?: (args: SpawnArgs) => Promise<Spawned>;
}

interface ThreadHostConfig {
  orchestratorId: string;
  replacementOrchestratorId: string;
  orchestratorIds: ReadonlySet<string>;
  workerId: (index: number) => string;
  runningStatus: string;
  idleStatus: string;
  goneStatus: string;
  workerFinalWords: string;
  threadGoneError: () => Error;
}

const startedWorker: Spawner = (_spawn, id) => Promise.resolve({ id, status: "starting" });

interface LookupContext {
  options: FakeThreadsOptions;
  config: ThreadHostConfig;
  routerIds: ReadonlySet<string>;
  destroyed: ReadonlySet<string>;
}

function resolveLookup(threadId: string, context: LookupContext) {
  const { options, config, routerIds, destroyed } = context;
  const isRouter = routerIds.has(threadId);
  const status = isRouter
    ? (options.orchestratorStatus?.() ?? config.idleStatus)
    : (options.workerStatus?.() ?? config.runningStatus);
  if (status === config.goneStatus) {
    return Promise.reject(config.threadGoneError());
  }
  return Promise.resolve({
    id: threadId,
    status,
    archivedAt: isRouter ? null : (options.workerArchivedAt?.() ?? null),
    deletedAt: null,
    canRestoreEnvironment: destroyed.has(threadId),
  });
}

function fakeThreads(options: FakeThreadsOptions, config: ThreadHostConfig) {
  const spawnWorker = options.spawnWorker ?? startedWorker;
  let workers = 0;
  let orchestrators = 0;
  const routerIds = new Set(config.orchestratorIds);
  const destroyed = new Set<string>();
  const lookup: LookupContext = { options, config, routerIds, destroyed };
  return {
    spawn: async (args: SpawnArgs) => {
      checkSpawnEnvironment(args.environment);
      if (!isWorkerSpawn(args)) {
        orchestrators += 1;
        if (orchestrators === 1) {
          return { id: config.orchestratorId, status: config.idleStatus };
        }
        if (options.respawnOrchestrator !== undefined) {
          const spawned = await options.respawnOrchestrator(args);
          routerIds.add(spawned.id);
          return spawned;
        }
        const id =
          orchestrators === 2
            ? config.replacementOrchestratorId
            : `${config.orchestratorId}_${orchestrators}`;
        routerIds.add(id);
        return { id, status: config.idleStatus };
      }
      workers += 1;
      return spawnWorker(args, config.workerId(workers));
    },
    get: ({ threadId }: { threadId: string }) => resolveLookup(threadId, lookup),
    output: () => ({ output: config.workerFinalWords }),
    events: { list: () => options.workerEvents?.() ?? [] },
    send: ({ threadId }: { threadId: string }) =>
      routerIds.has(threadId)
        ? (options.sendToOrchestrator?.() ?? Promise.resolve({}))
        : (options.sendToWorker?.() ?? Promise.resolve({})),
    retry: () => options.retryWorker?.() ?? Promise.resolve({}),
    archive: async ({ threadId }: { threadId: string }) => {
      if (options.archiveDestroysWorkspace) {
        destroyed.add(threadId);
      }
      if (routerIds.has(threadId)) {
        await options.archiveOrchestrator?.();
      }
      return {};
    },
    unarchive: ({ threadId }: { threadId: string }) =>
      (routerIds.has(threadId) ? options.unarchiveOrchestrator?.() : options.unarchiveWorker?.()) ??
      Promise.resolve({}),
    restoreEnvironment: async ({ threadId }: { threadId: string }) => {
      await options.restoreWorkspace?.();
      destroyed.delete(threadId);
      return { id: threadId, status: "starting" };
    },
    wait: ({ threadId }: { threadId: string }) => ({ matched: true, threadId }),
    stop: () => ({}),
    context: () => options.orchestratorContext?.() ?? { usage: null },
    compact: () => ({ ok: true }),
    clearContext: () => ({ ok: true }),
  };
}

export { type FakeThreadsOptions, fakeThreads, type Spawned };
