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
  archiveDestroysWorkspace?: boolean;
  restoreWorkspace?: () => Promise<unknown>;
  sendToOrchestrator?: () => Promise<unknown>;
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

function resolveLookup(
  threadId: string,
  options: FakeThreadsOptions,
  config: ThreadHostConfig,
  destroyed: ReadonlySet<string>,
) {
  const isRouter = config.orchestratorIds.has(threadId);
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
  const respawnOrchestrator =
    options.respawnOrchestrator ??
    (() => Promise.resolve({ id: config.replacementOrchestratorId, status: config.idleStatus }));
  let workers = 0;
  let orchestrators = 0;
  const destroyed = new Set<string>();
  return {
    spawn: (args: SpawnArgs) => {
      checkSpawnEnvironment(args.environment);
      if (!isWorkerSpawn(args)) {
        orchestrators += 1;
        return orchestrators === 1
          ? { id: config.orchestratorId, status: config.idleStatus }
          : respawnOrchestrator(args);
      }
      workers += 1;
      return spawnWorker(args, config.workerId(workers));
    },
    get: ({ threadId }: { threadId: string }) =>
      resolveLookup(threadId, options, config, destroyed),
    output: () => ({ output: config.workerFinalWords }),
    events: { list: () => options.workerEvents?.() ?? [] },
    send: ({ threadId }: { threadId: string }) =>
      config.orchestratorIds.has(threadId)
        ? (options.sendToOrchestrator?.() ?? Promise.resolve({}))
        : (options.sendToWorker?.() ?? Promise.resolve({})),
    retry: () => options.retryWorker?.() ?? Promise.resolve({}),
    archive: ({ threadId }: { threadId: string }) => {
      if (options.archiveDestroysWorkspace) {
        destroyed.add(threadId);
      }
      return {};
    },
    unarchive: () => options.unarchiveWorker?.() ?? Promise.resolve({}),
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
