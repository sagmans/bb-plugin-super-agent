/**
 * Super Agent backend entry. Wires the ticket store, the orchestrator, the
 * supervisor that turns tickets into worker threads, the agent
 * tools, the thread lifecycle events that bring results back, and the
 * RPC/CLI surfaces the UI and the operator use.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  ARCHIVE_UNDO_GRACE_MS,
  CLI_COMMAND_STATUS,
  CLI_JSON_FLAG,
  CLI_NAME,
  CLI_STATUS_USAGE,
  NOTICE_RETRY_BASE_MS,
  NOTICE_SEND_ATTEMPTS,
  TICKETS_CHANGED_CHANNEL,
  WORKER_LOCK_WAIT_MS,
} from "./src/constants.ts";
import { withFields } from "./src/log.ts";
import { Orchestrator } from "./src/orchestrator.ts";
import { openTicketViews, registerRpc } from "./src/rpc.ts";
import { defineSettings, orchestratorModeOf, workerLimit, workerModeOf } from "./src/settings.ts";
import { Supervisor } from "./src/supervisor.ts";
import { TicketStore } from "./src/tickets.ts";
import { registerTools } from "./src/tools.ts";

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

/** Worker thread events are how results and failures flow back into tickets. */
function registerLifecycleEvents(bb: BbPluginApi, store: TicketStore, supervisor: Supervisor) {
  const guard = createGuard(bb);
  bb.events.on(
    "thread.active",
    guard("thread.active", ({ thread }) => store.markActive(thread.id)),
  );
  bb.events.on(
    "thread.idle",
    guard("thread.idle", ({ thread, lastAssistantText }) =>
      supervisor.onWorkerIdle(thread.id, lastAssistantText),
    ),
  );
  bb.events.on(
    "thread.failed",
    guard("thread.failed", ({ thread, error }) => supervisor.onWorkerFailed(thread.id, error)),
  );
  bb.events.on(
    "thread.deleted",
    guard("thread.deleted", ({ thread }) => supervisor.onThreadDeleted(thread.id)),
  );
  bb.events.on(
    "thread.archived",
    guard("thread.archived", ({ thread }) => supervisor.onWorkerArchived(thread.id)),
  );
}

function registerCli(bb: BbPluginApi, store: TicketStore, maxWorkers: () => number) {
  bb.cli.register({
    name: CLI_NAME,
    summary: "Inspect the Super Agent orchestrator and its tickets",
    commands: [
      {
        name: CLI_COMMAND_STATUS,
        summary: "Show the orchestrator thread and open tickets",
        usage: CLI_STATUS_USAGE,
      },
    ],
    run(argv) {
      const json = argv.includes(CLI_JSON_FLAG);
      const [command] = argv.filter((arg) => arg !== CLI_JSON_FLAG);
      if (command !== CLI_COMMAND_STATUS) {
        return { exitCode: 1, stderr: `Usage: ${CLI_STATUS_USAGE}` };
      }
      const status = {
        orchestratorThreadId: store.orchestratorThreadId,
        maxConcurrentWorkers: maxWorkers(),
        working: store.workingTickets().length,
        tickets: openTicketViews(store),
      };
      if (json) {
        return { exitCode: 0, stdout: JSON.stringify(status) };
      }
      const lines = [
        `Orchestrator: ${status.orchestratorThreadId ?? "(not created yet)"}`,
        `Workers: ${status.working}/${status.maxConcurrentWorkers} busy`,
        ...status.tickets.map(
          (ticket) =>
            `${ticket.id} [${ticket.stage}] ${ticket.title} (${ticket.projectName}) ${ticket.workerThreadId ?? ""}`,
        ),
      ];
      return { exitCode: 0, stdout: lines.join("\n") };
    },
  });
}

/** What a caller that builds the plugin itself may change; bb loads it with no options. */
interface PluginOptions {
  /** See `WORKER_LOCK_WAIT_MS`; no user setting, because only the smoke scenarios need another value. */
  workerLockWaitMs?: number;
  /** See `NOTICE_RETRY_BASE_MS`; the smoke scenarios shorten it, so a lost notice does not slow a run. */
  noticeRetryBaseMs?: number;
  /** See `ARCHIVE_UNDO_GRACE_MS`; the smoke scenarios shorten it, so an archive step does not wait for bb's real window. */
  archiveUndoGraceMs?: number;
}

async function startPlugin(
  bb: BbPluginApi,
  {
    workerLockWaitMs = WORKER_LOCK_WAIT_MS,
    noticeRetryBaseMs = NOTICE_RETRY_BASE_MS,
    archiveUndoGraceMs = ARCHIVE_UNDO_GRACE_MS,
  }: PluginOptions = {},
) {
  // bb does not reload a plugin when its settings change (seen while
  // dogfooding), so every reader asks for the current value.
  const settings = defineSettings(bb);
  let values = await settings.get();
  const maxWorkers = () => workerLimit(values.maxConcurrentWorkers);
  const workerPermissionMode = () => workerModeOf(values.workerPermissionMode);
  const orchestratorPermissionMode = () => orchestratorModeOf(values.orchestratorPermissionMode);
  const newProjectSettings = () => ({
    root: values.newProjectRoot,
    hostId: values.newProjectHostId,
  });

  const store: TicketStore = new TicketStore(bb.storage.kv, () => {
    bb.realtime.publish(TICKETS_CHANGED_CHANNEL, { open: store.openTickets().length });
  });
  await store.load();
  const orchestrator = new Orchestrator(bb, store, {
    noticeRetry: { attempts: NOTICE_SEND_ATTEMPTS, baseDelayMs: noticeRetryBaseMs },
    permissionCeiling: orchestratorPermissionMode,
  });
  const supervisor = new Supervisor(bb, store, orchestrator, {
    maxWorkers,
    workerPermissionCeiling: workerPermissionMode,
    workerLockWaitMs,
    archiveUndoGraceMs,
  });
  // A reloaded plugin starts a new supervisor. bb fences the old one's
  // calls; its pending archive checks are timers, which only it can drop.
  bb.onDispose(() => supervisor.dispose());

  registerTools(bb, store, supervisor, newProjectSettings);
  registerLifecycleEvents(bb, store, supervisor);
  registerRpc(bb, store, orchestrator, supervisor);
  registerCli(bb, store, maxWorkers);

  settings.onChange((next) => {
    values = next;
    bb.log.info(
      withFields("settings changed", {
        maxWorkers: maxWorkers(),
        workerPermissionMode: workerPermissionMode(),
        orchestratorPermissionMode: orchestratorPermissionMode(),
      }),
    );
    // A higher limit frees slots for queued tickets now, not at the next event.
    supervisor.drainQueue().catch((cause: unknown) => {
      bb.log.error(withFields("drain after settings change failed", { cause: String(cause) }));
    });
  });

  bb.log.info(withFields("loaded", { maxWorkers: maxWorkers(), open: store.openTickets().length }));
  // Not awaited: catching up may spawn workers, and load must not wait on
  // that. Every step is an atomic store transition, so live events may
  // interleave safely.
  supervisor.reconcile().catch((cause: unknown) => {
    // A failed catch-up must not block the UI; the next event retries the queue.
    bb.log.error(withFields("reconcile on load failed", { cause: String(cause) }));
  });
}

/** The plugin as bb loads it. */
function plugin(bb: BbPluginApi): Promise<void> {
  return startPlugin(bb);
}

/**
 * The plugin with options, for the smoke scenarios: a refusal that takes
 * minutes in real use must be reachable in a test run.
 */
function pluginWith(options: PluginOptions): (bb: BbPluginApi) => Promise<void> {
  return (bb) => startPlugin(bb, options);
}

export { pluginWith };
export default plugin;
