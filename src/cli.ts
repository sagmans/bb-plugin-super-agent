/**
 * Operator CLI (`bb super-agent ...`) declared through the SDK's `defineCli`
 * so `--help`, flag validation, and `--json` error envelopes match every
 * other bb command.
 */

import { type BbPluginApi, cliCommand, defineCli, PluginCliError } from "@get-bb/plugin-sdk";
import {
  BB_ENTITY_ID_PATTERN,
  CLI_COMMAND_ARCHIVE,
  CLI_COMMAND_CLOSE,
  CLI_COMMAND_NEW,
  CLI_COMMAND_RESET_CONTEXT,
  CLI_COMMAND_RETRY,
  CLI_COMMAND_SHOW,
  CLI_COMMAND_STATUS,
  CLI_COMMAND_UNARCHIVE,
  CLI_NAME,
  ISSUE_ID_EXAMPLE,
  MAX_MESSAGE_LENGTH,
  TICKET_REF_PATTERN,
} from "./constants.ts";
import type { Orchestrator } from "./orchestrator.ts";
import type { Supervisor } from "./supervisor.ts";
import { SupervisorError } from "./supervisor-error.ts";
import { closeResultText } from "./ticket-format.ts";
import { type Ticket, ticketLabel } from "./ticket-model.ts";
import { requireTicket } from "./ticket-refs.ts";
import type { TicketStore } from "./tickets.ts";
import {
  openTicketViews,
  type SessionView,
  sessionViews,
  type TicketView,
  ticketViewOf,
} from "./views.ts";

/** Dependencies required by the Super Agent CLI subcommands. */
interface CliDeps {
  bb: BbPluginApi;
  store: TicketStore;
  orchestrator: Orchestrator;
  supervisor: Supervisor;
  maxWorkers: () => number;
}

const JSON_OPTION = {
  json: { type: "boolean" as const, description: "Emit machine-readable JSON" },
};

const TICKET_POSITIONAL = [
  {
    name: "ticketId",
    description: `Ticket id (T-12) or Linear issue id (${ISSUE_ID_EXAMPLE})`,
    required: true as const,
  },
] as const;

const THREAD_POSITIONAL = [
  {
    name: "threadId",
    description: "Super Agent thread id (from `bb super-agent status`)",
    required: true as const,
  },
] as const;

function parseTicketRef(raw: string): string {
  const ref = raw.trim();
  if (!TICKET_REF_PATTERN.test(ref)) {
    throw new PluginCliError(`Invalid ticket id "${ref}".`, {
      code: "invalid_ticket_id",
      hint: `Ticket ids look like T-12 or a Linear issue id such as ${ISSUE_ID_EXAMPLE}. Run \`bb super-agent status\` to list open tickets.`,
    });
  }
  return ref;
}

function parseThreadId(raw: string): string {
  const id = raw.trim();
  if (!BB_ENTITY_ID_PATTERN.test(id)) {
    throw new PluginCliError(`Invalid thread id "${id}".`, {
      code: "invalid_thread_id",
      hint: "Run `bb super-agent status` to list Super Agent threads.",
    });
  }
  return id;
}

function asCliError(cause: unknown, code: string, hint?: string): never {
  if (cause instanceof SupervisorError) {
    const error = new PluginCliError(cause.message, { code, hint });
    error.cause = cause;
    throw error;
  }
  throw cause;
}

/** Formats optional ticket fields cleanly for human-readable `show` output. */
function formatTicketLines(ticket: Ticket): string[] {
  const ending = ticket.outcome === null ? "" : `: ${ticket.outcome}`;
  const issuesValue = ticket.issues.length === 0 ? null : ticket.issues.join(", ");
  const optionalFields: readonly [string, string | null][] = [
    ["Issues", issuesValue],
    ["Session", ticket.orchestratorThreadId],
    ["Worker", ticket.workerThreadId],
    [
      "Related threads",
      ticket.relatedThreads.length === 0 ? null : ticket.relatedThreads.join(", "),
    ],
    ["Delivery", ticket.delivery],
    ["Question", ticket.question],
    ["Summary", ticket.summary],
  ];
  return [
    `${ticketLabel(ticket)} [${ticket.stage}${ending}] ${ticket.title}`,
    `Project: ${ticket.projectName}`,
    ...optionalFields.flatMap(([label, value]) => (value === null ? [] : [`${label}: ${value}`])),
  ];
}

/** Formats one open ticket line for human-readable `status` output. */
function formatStatusTicketLine(ticket: TicketView): string {
  const key = ticket.issues.length === 0 ? ticket.id : `${ticket.displayKey} (${ticket.id})`;
  const worker = ticket.workerThreadId === null ? "" : ` ${ticket.workerThreadId}`;
  const extra = ticket.issues.length > 1 ? ` [${ticket.issues.join(", ")}]` : "";
  return `${key} [${ticket.stage}] ${ticket.title} (${ticket.projectName})${worker}${extra}`;
}

/** Formats one Super Agent thread summary line for `status`. */
function formatSessionLine(session: SessionView): string {
  const state = session.archivedAt === null ? "active" : "archived";
  const keys = session.primaryKeys.length === 0 ? "" : ` [${session.primaryKeys.join(", ")}]`;
  return `  ${session.threadId} (${state}) ${session.title}${keys}`;
}

const TOKENS_PER_K = 1000;

function formatTokens(tokens: number): string {
  return tokens < TOKENS_PER_K ? `${tokens}` : `${(tokens / TOKENS_PER_K).toFixed(1)}k`;
}

function statusCommand({ store, orchestrator, maxWorkers }: CliDeps) {
  return cliCommand({
    summary: "Show Super Agent threads, worker slots, router context, and open tickets",
    options: JSON_OPTION,
    async run({ options }) {
      const context = await orchestrator.readContext();
      const sessions = sessionViews(store);
      const status = {
        orchestratorThreadId: store.orchestratorThreadId,
        sessions,
        maxConcurrentWorkers: maxWorkers(),
        working: store.workingTickets().length,
        noticeMode: orchestrator.currentNoticeMode(),
        context,
        tickets: openTicketViews(store),
      };
      if (options.json) {
        return { exitCode: 0, stdout: JSON.stringify(status) };
      }
      const activeCount = sessions.filter((session) => session.archivedAt === null).length;
      const archivedCount = sessions.length - activeCount;
      const contextLine =
        context === null
          ? []
          : [
              `Router context: ${context.percentUsed}% (${formatTokens(context.usedTokens)} / ${formatTokens(context.autoCompactAtTokens ?? context.contextWindowTokens)})`,
            ];
      const sessionLines =
        sessions.length === 0
          ? []
          : [
              `Sessions: ${activeCount} active, ${archivedCount} archived`,
              ...sessions.map(formatSessionLine),
            ];
      const lines = [
        `Orchestrator: ${status.orchestratorThreadId ?? "(not created yet)"} (notices: ${status.noticeMode})`,
        `Workers: ${status.working}/${status.maxConcurrentWorkers} busy`,
        ...contextLine,
        ...sessionLines,
        ...status.tickets.map(formatStatusTicketLine),
      ];
      return { exitCode: 0, stdout: lines.join("\n") };
    },
  });
}

function newSessionCommand({ orchestrator }: CliDeps) {
  return cliCommand({
    summary: "Start a new hidden Super Agent thread from a prompt",
    positionals: [
      {
        name: "prompt",
        description: "Opening prompt to route through a dedicated Super Agent thread",
        required: true as const,
      },
    ] as const,
    options: JSON_OPTION,
    async run({ positionals, options }) {
      const prompt = positionals.prompt.trim();
      if (prompt === "" || prompt.length > MAX_MESSAGE_LENGTH) {
        throw new PluginCliError("Prompt must be non-empty and within the maximum length.", {
          code: "invalid_prompt",
        });
      }
      try {
        const session = await orchestrator.createSession(prompt);
        const stdout = options.json
          ? JSON.stringify({ threadId: session.threadId, title: session.title })
          : `Started Super Agent thread ${session.threadId}: ${session.title}`;
        return { exitCode: 0, stdout };
      } catch (cause) {
        asCliError(cause, "session_create_failed");
      }
    },
  });
}

/** Shared CLI command builder for archiving and unarchiving one Super Agent thread. */
function sessionArchiveCommand({ orchestrator }: CliDeps, mode: "archive" | "unarchive") {
  const archiving = mode === "archive";
  return cliCommand({
    summary: archiving
      ? "Archive a Super Agent thread (hiding it under Archived)"
      : "Restore an archived Super Agent thread back to Active",
    positionals: THREAD_POSITIONAL,
    options: JSON_OPTION,
    async run({ positionals, options }) {
      const threadId = parseThreadId(positionals.threadId);
      try {
        if (archiving) {
          await orchestrator.archiveSession(threadId);
        } else {
          await orchestrator.unarchiveSession(threadId);
        }
        const jsonPayload = archiving
          ? { archived: true, threadId }
          : { unarchived: true, threadId };
        const text = archiving
          ? `Archived Super Agent thread ${threadId}.`
          : `Unarchived Super Agent thread ${threadId}.`;
        return { exitCode: 0, stdout: options.json ? JSON.stringify(jsonPayload) : text };
      } catch (cause) {
        asCliError(cause, archiving ? "session_archive_failed" : "session_unarchive_failed");
      }
    },
  });
}

function showCommand({ store }: CliDeps) {
  return cliCommand({
    summary: "Show full details of one ticket (by T-n or Linear issue id)",
    positionals: TICKET_POSITIONAL,
    options: JSON_OPTION,
    run({ positionals, options }) {
      const ref = parseTicketRef(positionals.ticketId);
      let ticket: Ticket;
      try {
        ticket = requireTicket(store, ref);
      } catch (cause) {
        asCliError(cause, "ticket_not_found", "Run `bb super-agent status` to list open tickets.");
      }
      const stdout = options.json
        ? JSON.stringify({ ...ticketViewOf(ticket), request: ticket.request })
        : formatTicketLines(ticket).join("\n");
      return { exitCode: 0, stdout };
    },
  });
}

function closeCommand({ supervisor }: CliDeps) {
  return cliCommand({
    summary:
      "Close a ticket (by T-n or Linear issue id) and release its worker; a ready ticket first gets its Linear issues finished",
    positionals: TICKET_POSITIONAL,
    options: {
      ...JSON_OPTION,
      force: {
        type: "boolean" as const,
        description: "Close a ready ticket without finishing its Linear issues",
      },
    },
    async run({ positionals, options }) {
      const ref = parseTicketRef(positionals.ticketId);
      try {
        const result = await supervisor.close(ref, { force: options.force === true });
        const stdout = options.json
          ? JSON.stringify({
              closed: result.kind === "closed",
              accepted: result.kind === "accepting",
              ticket: ticketViewOf(result.ticket),
            })
          : closeResultText(result);
        return { exitCode: 0, stdout };
      } catch (cause) {
        asCliError(cause, "close_refused");
      }
    },
  });
}

function retryCommand({ supervisor }: CliDeps) {
  return cliCommand({
    summary: "Try a failed or blocked ticket (by T-n or Linear issue id) again",
    positionals: TICKET_POSITIONAL,
    options: JSON_OPTION,
    async run({ positionals, options }) {
      const ref = parseTicketRef(positionals.ticketId);
      try {
        const retried = await supervisor.retry(ref);
        const stdout = options.json
          ? JSON.stringify({ retried: true, ticket: ticketViewOf(retried) })
          : `Retrying ${ticketLabel(retried)} (${retried.stage}).`;
        return { exitCode: 0, stdout };
      } catch (cause) {
        asCliError(cause, "retry_refused");
      }
    },
  });
}

function resetContextCommand({ orchestrator }: CliDeps) {
  return cliCommand({
    summary: "Compact (or clear with --clear) a Super Agent thread's context",
    options: {
      clear: {
        type: "boolean",
        description: "Clear context window instead of compacting into a summary",
      },
      thread: {
        type: "string",
        description: "Target Super Agent thread id (defaults to the latest active session)",
      },
      ...JSON_OPTION,
    },
    async run({ options }) {
      const action = options.clear ? "clear" : "compact";
      const requestedId = options.thread === undefined ? undefined : parseThreadId(options.thread);
      try {
        const threadId = await orchestrator.applyContextAction(action, requestedId);
        const stdout = options.json
          ? JSON.stringify({ ok: true, action, threadId })
          : `Super Agent context action "${action}" completed.`;
        return { exitCode: 0, stdout };
      } catch (cause) {
        asCliError(cause, "context_reset_failed");
      }
    },
  });
}

function registerCli(deps: CliDeps): void {
  deps.bb.cli.register(
    defineCli({
      name: CLI_NAME,
      summary: "Inspect and manage Super Agent threads and tickets",
      commands: {
        [CLI_COMMAND_STATUS]: statusCommand(deps),
        [CLI_COMMAND_NEW]: newSessionCommand(deps),
        [CLI_COMMAND_ARCHIVE]: sessionArchiveCommand(deps, "archive"),
        [CLI_COMMAND_UNARCHIVE]: sessionArchiveCommand(deps, "unarchive"),
        [CLI_COMMAND_SHOW]: showCommand(deps),
        [CLI_COMMAND_CLOSE]: closeCommand(deps),
        [CLI_COMMAND_RETRY]: retryCommand(deps),
        [CLI_COMMAND_RESET_CONTEXT]: resetContextCommand(deps),
      },
    }),
  );
}

export { registerCli };
