/**
 * Super Agent backend entry. Wires the ticket store, the orchestrator, the
 * supervisor that turns tickets into hidden worker threads, the agent
 * tools, the thread lifecycle events that bring results back, and the
 * RPC/CLI surfaces the page and the operator use.
 */

import { type BbPluginApi, defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  CLI_COMMAND_STATUS,
  CLI_JSON_FLAG,
  CLI_NAME,
  CLI_STATUS_USAGE,
  DEFAULT_MAX_WORKERS,
  DEFAULT_PROJECT_ROOT_DIRNAME,
  MAX_MAX_WORKERS,
  MIN_MAX_WORKERS,
  TICKET_ID_PATTERN,
  TICKETS_CHANGED_CHANNEL,
  WORKER_LOCK_WAIT_MS,
} from "./src/constants.ts";
import { withFields } from "./src/log.ts";
import { Orchestrator } from "./src/orchestrator.ts";
import { Supervisor } from "./src/supervisor.ts";
import { SupervisorError } from "./src/supervisor-error.ts";
import { PERSON_STAGES, TICKET_STAGES } from "./src/ticket-model.ts";
import { TicketStore } from "./src/tickets.ts";
import { registerTools } from "./src/tools.ts";

/** What the page needs per ticket; the request stays server-side to keep payloads small. */
const ticketViewSchema = z.object({
  id: z.string(),
  title: z.string(),
  projectName: z.string(),
  stage: z.enum(TICKET_STAGES),
  needsPerson: z.boolean(),
  summary: z.string().nullable(),
  question: z.string().nullable(),
  delivery: z.string().nullable(),
  workerThreadId: z.string().nullable(),
  updatedAt: z.number(),
});
type TicketView = z.infer<typeof ticketViewSchema>;

const rpcContract = defineRpcContract({
  ensure_orchestrator: {
    input: z.null(),
    output: z.object({ threadId: z.string() }),
  },
  tickets_list: {
    input: z.null(),
    output: z.object({ tickets: z.array(ticketViewSchema) }),
  },
  ticket_close: {
    input: z.object({ ticketId: z.string().regex(TICKET_ID_PATTERN) }),
    output: z.object({ closed: z.boolean() }),
  },
});

/** Settings live apart from `plugin` so the entry point stays a readable wiring list. */
function defineSettings(bb: BbPluginApi) {
  return bb.settings.define({
    maxConcurrentWorkers: {
      type: "number",
      label: "Concurrent workers",
      description: `How many worker threads may run a turn at once (${MIN_MAX_WORKERS}–${MAX_MAX_WORKERS}). Extra tickets wait in a queue.`,
      default: DEFAULT_MAX_WORKERS,
    },
    newProjectRoot: {
      type: "string",
      label: "Folder for new projects",
      description: `Absolute path that holds projects the Super Agent creates. Empty means ~/${DEFAULT_PROJECT_ROOT_DIRNAME}.`,
      default: "",
    },
    newProjectHostId: {
      type: "string",
      label: "Host for new projects",
      description:
        "bb host id to register new projects on. It must be the bb server's own machine. Empty means bb finds the server's machine itself.",
      default: "",
    },
  });
}

/** Clamps the worker limit; a non-number falls back to the default so the queue can never stall. */
function workerLimit(configured: number): number {
  if (!Number.isFinite(configured)) {
    return DEFAULT_MAX_WORKERS;
  }
  return Math.min(MAX_MAX_WORKERS, Math.max(MIN_MAX_WORKERS, Math.floor(configured)));
}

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
}

/** Shared by the RPC and the CLI so the page and the operator see the same tickets. */
function openTicketViews(store: TicketStore): TicketView[] {
  return store.openTickets().map((ticket) => ({
    id: ticket.id,
    title: ticket.title,
    projectName: ticket.projectName,
    stage: ticket.stage,
    needsPerson: PERSON_STAGES.has(ticket.stage),
    summary: ticket.summary,
    question: ticket.question,
    delivery: ticket.delivery,
    workerThreadId: ticket.workerThreadId,
    updatedAt: ticket.updatedAt,
  }));
}

function registerRpc(
  bb: BbPluginApi,
  store: TicketStore,
  orchestrator: Orchestrator,
  supervisor: Supervisor,
) {
  bb.rpc.register(rpcContract, {
    ensure_orchestrator: async () => ({ threadId: await orchestrator.ensure() }),
    // The contract expects a promise; the data is already in memory.
    tickets_list: () => Promise.resolve({ tickets: openTicketViews(store) }),
    ticket_close: async ({ ticketId }) => {
      try {
        await supervisor.close(ticketId);
        return { closed: true };
      } catch (cause) {
        // An unknown ticket is a stale page, not a server fault.
        if (cause instanceof SupervisorError) {
          return { closed: false };
        }
        throw cause;
      }
    },
  });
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
}

async function startPlugin(
  bb: BbPluginApi,
  { workerLockWaitMs = WORKER_LOCK_WAIT_MS }: PluginOptions = {},
) {
  // bb does not reload a plugin when its settings change (seen while
  // dogfooding), so every reader asks for the current value.
  const settings = defineSettings(bb);
  let values = await settings.get();
  const maxWorkers = () => workerLimit(values.maxConcurrentWorkers);
  const newProjectSettings = () => ({
    root: values.newProjectRoot,
    hostId: values.newProjectHostId,
  });

  const store: TicketStore = new TicketStore(bb.storage.kv, () => {
    bb.realtime.publish(TICKETS_CHANGED_CHANNEL, { open: store.openTickets().length });
  });
  await store.load();
  const orchestrator = new Orchestrator(bb, store);
  const supervisor = new Supervisor(bb, store, orchestrator, { maxWorkers, workerLockWaitMs });

  registerTools(bb, store, supervisor, newProjectSettings);
  registerLifecycleEvents(bb, store, supervisor);
  registerRpc(bb, store, orchestrator, supervisor);
  registerCli(bb, store, maxWorkers);

  settings.onChange((next) => {
    values = next;
    bb.log.info(withFields("settings changed", { maxWorkers: maxWorkers() }));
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
    // A failed catch-up must not block the page; the next event retries the queue.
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

export { pluginWith, rpcContract, type TicketView };
export default plugin;
