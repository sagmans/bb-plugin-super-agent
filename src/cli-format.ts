/**
 * Argument parsing, option definitions, error adaptation, and human-readable
 * output formatting helpers for the Super Agent CLI (`src/cli.ts`).
 */

import { type BbPluginApi, PluginCliError } from "@get-bb/plugin-sdk";
import { BB_ENTITY_ID_PATTERN, ISSUE_ID_EXAMPLE, TICKET_REF_PATTERN } from "./constants.ts";
import type { Orchestrator } from "./orchestrator.ts";
import type { Supervisor } from "./supervisor.ts";
import { SupervisorError } from "./supervisor-error.ts";
import { type Ticket, ticketLabel } from "./ticket-model.ts";
import type { TicketStore } from "./tickets.ts";
import type { SessionView, TicketView } from "./views.ts";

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

export {
  asCliError,
  type CliDeps,
  formatSessionLine,
  formatStatusTicketLine,
  formatTicketLines,
  formatTokens,
  JSON_OPTION,
  parseThreadId,
  parseTicketRef,
  THREAD_POSITIONAL,
  TICKET_POSITIONAL,
};
