/**
 * Super Agent backend entry. Wires the ticket store, the stateless
 * orchestrator (coalesced notices + context hygiene), the supervisor that
 * turns tickets into worker threads, the agent tools, lifecycle events, and
 * the RPC/CLI surfaces.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { registerCli } from "./src/cli.ts";
import { TICKETS_CHANGED_CHANNEL } from "./src/constants.ts";
import { CliLinearBridge, type LinearBridge } from "./src/linear-bridge.ts";
import { withFields } from "./src/log.ts";
import { Orchestrator } from "./src/orchestrator.ts";
import { registerRpc } from "./src/rpc.ts";
import { defineSettings, settingReaders } from "./src/settings.ts";
import { CONTEXT_MAINTENANCE_COOLDOWN_MS, NOTICE_COALESCE_MS } from "./src/settings-constants.ts";
import { Supervisor } from "./src/supervisor.ts";
import { TicketStore } from "./src/tickets.ts";
import {
  ARCHIVE_UNDO_GRACE_MS,
  NOTICE_RETRY_BASE_MS,
  NOTICE_SEND_ATTEMPTS,
  WAITING_WORKER_GRACE_MS,
  WAITING_WORKER_MAX_WAIT_MS,
  WAITING_WORKER_RECHECK_MS,
  WORKER_LOCK_WAIT_MS,
} from "./src/timing-constants.ts";
import { registerTools } from "./src/tools.ts";
import type { WaitTimings } from "./src/waiting-workers.ts";
import { gitWorkerClones, type WorkerClones } from "./src/worker-clones.ts";
import { profileForLog } from "./src/worker-profile.ts";

/**
 * Lifecycle events are fire-and-forget; failures are logged here, at the
 * boundary that handles them, with the ids needed to diagnose.
 */
function createGuard(bb: BbPluginApi) {
  return <T extends { thread: { id: string } }>(
    event: string,
    handler: (payload: T) => Promise<void>,
  ) =>
    async (payload: T) => {
      try {
        await handler(payload);
      } catch (cause) {
        bb.log.error(
          withFields("event handler failed", {
            event,
            threadId: payload.thread.id,
            cause: String(cause),
          }),
        );
      }
    };
}

/** Thread lifecycle events drive both worker ticket settlement and orchestrator outbox/context hygiene. */
function registerLifecycleEvents(
  bb: BbPluginApi,
  store: TicketStore,
  orchestrator: Orchestrator,
  supervisor: Supervisor,
) {
  const guard = createGuard(bb);
  bb.events.on(
    "thread.active",
    guard("thread.active", async ({ thread }) => {
      supervisor.onThreadActive(thread.id);
      await Promise.all([orchestrator.onActive(thread.id), store.markActive(thread.id)]);
    }),
  );
  bb.events.on(
    "thread.idle",
    guard("thread.idle", async ({ thread, lastAssistantText }) => {
      await Promise.all([
        supervisor.onWorkerIdle(thread.id, lastAssistantText),
        orchestrator.onIdle(thread.id),
        supervisor.onThreadEnded(),
      ]);
    }),
  );
  bb.events.on(
    "thread.failed",
    guard("thread.failed", async ({ thread, error }) => {
      await Promise.all([supervisor.onWorkerFailed(thread.id, error), supervisor.onThreadEnded()]);
    }),
  );
  bb.events.on(
    "thread.deleted",
    guard("thread.deleted", async ({ thread }) => {
      await Promise.all([supervisor.onThreadDeleted(thread.id), supervisor.onThreadEnded()]);
    }),
  );
  bb.events.on(
    "thread.archived",
    guard("thread.archived", async ({ thread }) => {
      await Promise.all([
        orchestrator.onArchived(thread.id),
        supervisor.onWorkerArchived(thread.id),
        supervisor.onThreadEnded(),
      ]);
    }),
  );
  bb.events.on(
    "thread.unarchived",
    guard("thread.unarchived", ({ thread }) => orchestrator.onUnarchived(thread.id)),
  );
}

/** What a caller that builds the plugin itself may change; bb loads it with no options. */
interface PluginOptions {
  /** See `WORKER_LOCK_WAIT_MS`; no user setting, because only the smoke scenarios need another value. */
  workerLockWaitMs?: number;
  /** See `NOTICE_RETRY_BASE_MS`; the smoke scenarios shorten it, so a lost notice does not slow a run. */
  noticeRetryBaseMs?: number;
  /** See `NOTICE_COALESCE_MS`; the smoke scenarios shorten or zero it for deterministic timing. */
  noticeCoalesceMs?: number;
  /** See `CONTEXT_MAINTENANCE_COOLDOWN_MS`; shortened in smoke scenarios that check auto-hygiene. */
  contextCooldownMs?: number;
  /** See `ARCHIVE_UNDO_GRACE_MS`; the smoke scenarios shorten it, so an archive step does not wait for bb's real window. */
  archiveUndoGraceMs?: number;
  /** See `WAITING_WORKER_GRACE_MS`; the smoke scenarios shorten it, so a waiting worker settles within a run. */
  waitingWorkerGraceMs?: number;
  /** See `WAITING_WORKER_RECHECK_MS`; the smoke scenarios shorten it to reach a recheck. */
  waitingWorkerRecheckMs?: number;
  /** See `WAITING_WORKER_MAX_WAIT_MS`; the smoke scenarios shorten it to reach the limit. */
  waitingWorkerMaxWaitMs?: number;
  /** Override for Linear CLI calls so smoke scenarios stay offline and deterministic. */
  linearBridge?: LinearBridge;
  /** Override for ticket clones, so smoke scenarios with a fake bb need no git and no network. */
  workerClones?: WorkerClones;
}

function watchSettings(
  bb: BbPluginApi,
  readers: ReturnType<typeof settingReaders>,
  supervisor: Supervisor,
): () => void {
  return () => {
    bb.log.info(
      withFields("settings changed", {
        maxWorkers: readers.maxWorkers(),
        workerPermissionMode: readers.workerPermissionMode(),
        workerProfile: profileForLog(readers.workerProfile),
        orchestratorPermissionMode: readers.orchestratorPermissionMode(),
        orchestratorProfile: profileForLog(readers.orchestratorProfile),
        noticeMode: readers.noticeMode(),
        contextPolicy: readers.contextPolicy(),
        contextResetPercent: readers.contextResetPercent(),
        linearTracking: readers.tools.linearTracking(),
      }),
    );
    // A higher limit frees slots for queued tickets now, not at the next event.
    supervisor.drainQueue().catch((cause: unknown) => {
      bb.log.error(withFields("drain after settings change failed", { cause: String(cause) }));
    });
  };
}

/** See `WaitingWorkers`; the smoke scenarios shorten each wait. */
function waitTimings(options: PluginOptions): WaitTimings {
  return {
    graceMs: options.waitingWorkerGraceMs ?? WAITING_WORKER_GRACE_MS,
    recheckMs: options.waitingWorkerRecheckMs ?? WAITING_WORKER_RECHECK_MS,
    maxWaitMs: options.waitingWorkerMaxWaitMs ?? WAITING_WORKER_MAX_WAIT_MS,
  };
}

async function startPlugin(bb: BbPluginApi, options: PluginOptions = {}) {
  const settings = defineSettings(bb);
  let values = await settings.get();
  const readers = settingReaders(() => values);
  const store: TicketStore = new TicketStore(bb.storage.kv, () => {
    bb.realtime.publish(TICKETS_CHANGED_CHANNEL, { open: store.openTickets().length });
  });
  await store.load();
  const orchestrator = new Orchestrator(bb, store, {
    noticeRetry: {
      attempts: NOTICE_SEND_ATTEMPTS,
      baseDelayMs: options.noticeRetryBaseMs ?? NOTICE_RETRY_BASE_MS,
    },
    noticeCoalesceMs: options.noticeCoalesceMs ?? NOTICE_COALESCE_MS,
    noticeMode: readers.noticeMode,
    permissionCeiling: readers.orchestratorPermissionMode,
    projectId: readers.orchestratorProjectId,
    profile: readers.orchestratorProfile,
    contextPolicy: readers.contextPolicy,
    contextResetPercent: readers.contextResetPercent,
    contextCooldownMs: options.contextCooldownMs ?? CONTEXT_MAINTENANCE_COOLDOWN_MS,
  });
  const supervisor = new Supervisor(bb, store, orchestrator, {
    maxWorkers: readers.maxWorkers,
    workerPermissionCeiling: readers.workerPermissionMode,
    workerProfile: readers.workerProfile,
    linearTracking: readers.tools.linearTracking,
    linearBridge: options.linearBridge ?? new CliLinearBridge(bb.log),
    workerClones: options.workerClones ?? gitWorkerClones(bb.sdk),
    workerLockWaitMs: options.workerLockWaitMs ?? WORKER_LOCK_WAIT_MS,
    archiveUndoGraceMs: options.archiveUndoGraceMs ?? ARCHIVE_UNDO_GRACE_MS,
    waitingWorkers: waitTimings(options),
  });
  // A reloaded plugin starts fresh instances; drop pending archive and coalescing timers on dispose.
  bb.onDispose(() => {
    supervisor.dispose();
    orchestrator.dispose();
  });
  registerTools({ bb, store, orchestrator, supervisor, ...readers.tools });
  registerLifecycleEvents(bb, store, orchestrator, supervisor);
  registerRpc({ bb, store, orchestrator, supervisor, maxWorkers: readers.maxWorkers });
  registerCli({ bb, store, orchestrator, supervisor, maxWorkers: readers.maxWorkers });
  const onSettingsChanged = watchSettings(bb, readers, supervisor);
  settings.onChange((next) => {
    values = next;
    onSettingsChanged();
  });
  bb.log.info(
    withFields("loaded", { maxWorkers: readers.maxWorkers(), open: store.openTickets().length }),
  );
  // Not awaited: bb calls may be slow, and load must not wait on hiding old chats.
  orchestrator.concealLegacySession().catch((cause: unknown) => {
    bb.log.error(withFields("conceal legacy session on load failed", { cause: String(cause) }));
  });
  // Not awaited: catching up may spawn workers, and load must not wait on that.
  supervisor.reconcile().catch((cause: unknown) => {
    bb.log.error(withFields("reconcile on load failed", { cause: String(cause) }));
  });
}

/** The plugin as bb loads it. */
function plugin(bb: BbPluginApi): Promise<void> {
  return startPlugin(bb);
}

/**
 * The plugin with options, for the smoke scenarios: a refusal or burst wait
 * that takes seconds or minutes in real use must be reachable in a test run.
 */
function pluginWith(options: PluginOptions): (bb: BbPluginApi) => Promise<void> {
  return (bb) => startPlugin(bb, options);
}

export { pluginWith };
export default plugin;
