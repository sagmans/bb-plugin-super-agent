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

/** A thread that is neither a worker nor a Super Agent thread, such as one a worker started. */
interface OtherThread {
  status: string;
  createdAt: number;
  archivedAt: number | null;
  /** The user has not read its latest result yet. */
  unread?: boolean;
  /** It waits on the user: a question or a permission prompt. */
  pending?: boolean;
}

/** When the fake host's threads last asked for attention; a read thread was read then. */
const ATTENTION_AT = 1;

interface FakeThreadsOptions {
  /** Threads looked up by id before the worker rules apply; an archive marks one archived. */
  otherThreads?: Map<string, OtherThread>;
  /** Each thread's descendants among `otherThreads`, children first, as bb lists them. */
  descendants?: Map<string, readonly string[]>;
  /** Threads bb's archive of each thread would also take, such as lifecycle-owned ones. */
  cascade?: Map<string, readonly string[]>;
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
  /**
   * Where bb says the workers run, when that is not the folder of their
   * start: a worker of an earlier plugin version sits in a bb worktree.
   */
  workerFolder?: string;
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

/** The id bb gives the environment of a thread; one per thread is enough for the fake. */
const environmentIdOf = (threadId: string) => `env_${threadId}`;

const startedWorker: Spawner = (_spawn, id) => Promise.resolve({ id, status: "starting" });

interface LookupContext {
  options: FakeThreadsOptions;
  config: ThreadHostConfig;
  routerIds: ReadonlySet<string>;
  destroyed: Set<string>;
}

function resolveLookup(threadId: string, context: LookupContext) {
  const { options, config, routerIds, destroyed } = context;
  const other = options.otherThreads?.get(threadId);
  if (other !== undefined) {
    return Promise.resolve({ id: threadId, deletedAt: null, ...other });
  }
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
    environmentId: environmentIdOf(threadId),
    canRestoreEnvironment: destroyed.has(threadId),
  });
}

/** bb's archive as the scenarios need it: marks other threads, may destroy a worktree, can stall. */
async function archiveThread(threadId: string, context: LookupContext): Promise<object> {
  const { options, routerIds } = context;
  const other = options.otherThreads?.get(threadId);
  if (other !== undefined) {
    other.archivedAt = Date.now();
  }
  if (options.archiveDestroysWorkspace) {
    context.destroyed.add(threadId);
  }
  if (routerIds.has(threadId)) {
    await options.archiveOrchestrator?.();
  }
  return {};
}

/** bb's tree lookups over `otherThreads`: descendants, archive cascade, and rows by id. */
function fakeTree(options: FakeThreadsOptions) {
  const tree = options.descendants ?? new Map<string, readonly string[]>();
  return {
    // biome-ignore lint/style/useNamingConvention: BB plugin SDK names this threads method experimental_listDescendants.
    experimental_listDescendants: ({ threadIds }: { threadIds: readonly string[] }) => ({
      threads: threadIds.map((threadId) => ({ threadId, descendantIds: tree.get(threadId) ?? [] })),
    }),
    // biome-ignore lint/style/useNamingConvention: BB plugin SDK names this threads method experimental_listCascade.
    experimental_listCascade: ({ threadIds }: { threadIds: readonly string[] }) => ({
      threads: threadIds.map((threadId) => ({
        threadId,
        cascadeThreadIds: options.cascade?.get(threadId) ?? [],
      })),
    }),
    list: (args?: { threadIds?: readonly string[] }) =>
      (args?.threadIds ?? []).flatMap((id) => {
        const other = options.otherThreads?.get(id);
        if (other === undefined) {
          return [];
        }
        return [
          {
            id,
            status: other.status,
            createdAt: other.createdAt,
            archivedAt: other.archivedAt,
            hasPendingInteraction: other.pending === true,
            queuedWork: "none",
            latestAttentionAt: ATTENTION_AT,
            lastReadAt: other.unread === true ? null : ATTENTION_AT,
          },
        ];
      }),
  };
}

/** The folder each worker started in, by environment id, as bb would report it. */
type WorkerFolders = Map<string, string | null>;

function fakeEnvironments(options: FakeThreadsOptions, folders: WorkerFolders) {
  return {
    get: ({ environmentId }: { environmentId: string }) =>
      Promise.resolve({
        id: environmentId,
        path: options.workerFolder ?? folders.get(environmentId) ?? null,
      }),
  };
}

function makeThreadSpawner(
  options: FakeThreadsOptions,
  config: ThreadHostConfig,
  routerIds: Set<string>,
  folders: WorkerFolders,
) {
  const spawnWorker = options.spawnWorker ?? startedWorker;
  let workers = 0;
  let orchestrators = 0;
  return async (args: SpawnArgs) => {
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
    const spawned = await spawnWorker(args, config.workerId(workers));
    folders.set(environmentIdOf(spawned.id), args.environment?.workspace?.path ?? null);
    return spawned;
  };
}

function fakeThreads(options: FakeThreadsOptions, config: ThreadHostConfig) {
  const routerIds = new Set(config.orchestratorIds);
  const destroyed = new Set<string>();
  const lookup: LookupContext = { options, config, routerIds, destroyed };
  const folders: WorkerFolders = new Map();
  const environments = fakeEnvironments(options, folders);
  const threads = {
    spawn: makeThreadSpawner(options, config, routerIds, folders),
    get: ({ threadId }: { threadId: string }) => resolveLookup(threadId, lookup),
    output: () => ({ output: config.workerFinalWords }),
    events: { list: () => options.workerEvents?.() ?? [] },
    send: ({ threadId }: { threadId: string }) =>
      routerIds.has(threadId)
        ? (options.sendToOrchestrator?.() ?? Promise.resolve({}))
        : (options.sendToWorker?.() ?? Promise.resolve({})),
    retry: () => options.retryWorker?.() ?? Promise.resolve({}),
    archive: ({ threadId }: { threadId: string }) => archiveThread(threadId, lookup),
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
    ...fakeTree(options),
  };
  return { threads, environments };
}

export { type FakeThreadsOptions, fakeThreads, type OtherThread, type Spawned };
