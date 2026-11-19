/**
 * Operator CLI (`bb super-agent ...`) declared through the SDK's `defineCli`
 * so `--help`, flag validation, and `--json` error envelopes match every
 * other bb command.
 */

import { type BbPluginApi, cliCommand, defineCli, PluginCliError } from "@get-bb/plugin-sdk";
import {
  CLI_COMMAND_CLOSE,
  CLI_COMMAND_RESET_CONTEXT,
  CLI_COMMAND_RETRY,
  CLI_COMMAND_SHOW,
  CLI_COMMAND_STATUS,
  CLI_NAME,
  ISSUE_ID_EXAMPLE,
  TICKET_REF_PATTERN,
} from "./constants.ts";
import type { Orchestrator } from "./orchestrator.ts";
import { openTicketViews, type TicketView, ticketViewOf } from "./rpc.ts";
import type { Supervisor } from "./supervisor.ts";
import { SupervisorError } from "./supervisor-error.ts";
import { type Ticket, ticketLabel } from "./ticket-model.ts";
import { requireTicket } from "./ticket-refs.ts";
import type { TicketStore } from "./tickets.ts";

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
    ["Worker", ticket.workerThreadId],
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

const TOKENS_PER_K = 1000;

function formatTokens(tokens: number): string {
  return tokens < TOKENS_PER_K ? `${tokens}` : `${(tokens / TOKENS_PER_K).toFixed(1)}k`;
}

function statusCommand({ store, orchestrator, maxWorkers }: CliDeps) {
  return cliCommand({
    summary: "Show the orchestrator thread, worker slots, router context, and open tickets",
    options: JSON_OPTION,
    async run({ options }) {
      const context = await orchestrator.readContext();
      const status = {
        orchestratorThreadId: store.orchestratorThreadId,
        maxConcurrentWorkers: maxWorkers(),
        working: store.workingTickets().length,
        noticeMode: orchestrator.currentNoticeMode(),
        context,
        tickets: openTicketViews(store),
      };
      if (options.json) {
        return { exitCode: 0, stdout: JSON.stringify(status) };
      }
      const contextLine =
        context === null
          ? []
          : [
              `Router context: ${context.percentUsed}% (${formatTokens(context.usedTokens)} / ${formatTokens(context.autoCompactAtTokens ?? context.contextWindowTokens)})`,
            ];
      const lines = [
        `Orchestrator: ${status.orchestratorThreadId ?? "(not created yet)"} (notices: ${status.noticeMode})`,
        `Workers: ${status.working}/${status.maxConcurrentWorkers} busy`,
        ...contextLine,
        ...status.tickets.map(formatStatusTicketLine),
      ];
      return { exitCode: 0, stdout: lines.join("\n") };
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
    summary: "Close a ticket (by T-n or Linear issue id) and release its worker",
    positionals: TICKET_POSITIONAL,
    options: JSON_OPTION,
    async run({ positionals, options }) {
      const ref = parseTicketRef(positionals.ticketId);
      try {
        const closed = await supervisor.close(ref);
        const stdout = options.json
          ? JSON.stringify({ closed: true, ticket: ticketViewOf(closed) })
          : `Closed ${ticketLabel(closed)}.`;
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
    summary: "Compact (or clear with --clear) the Super Agent chat context",
    options: {
      clear: {
        type: "boolean",
        description: "Clear context window instead of compacting into a summary",
      },
      ...JSON_OPTION,
    },
    async run({ options }) {
      const action = options.clear ? "clear" : "compact";
      try {
        await orchestrator.applyContextAction(action);
        const stdout = options.json
          ? JSON.stringify({ ok: true, action })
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
      summary: "Inspect and manage the Super Agent orchestrator and its tickets",
      commands: {
        [CLI_COMMAND_STATUS]: statusCommand(deps),
        [CLI_COMMAND_SHOW]: showCommand(deps),
        [CLI_COMMAND_CLOSE]: closeCommand(deps),
        [CLI_COMMAND_RETRY]: retryCommand(deps),
        [CLI_COMMAND_RESET_CONTEXT]: resetContextCommand(deps),
      },
    }),
  );
}

export { registerCli };
