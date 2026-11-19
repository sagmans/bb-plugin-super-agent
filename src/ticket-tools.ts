/**
 * The orchestrator tools that act on one existing ticket: pass a message,
 * close it, try it again. Each is a thin door to the supervisor, which
 * owns the rules; the trust check comes from `registerOrchestratorTool`.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  MAX_CLOSED_TICKETS_LISTED,
  MAX_DETAIL_REQUEST_EXCERPT,
  MAX_MESSAGE_LENGTH,
  TICKET_ID_PATTERN,
  TOOL_CLOSE,
  TOOL_DETAIL,
  TOOL_MESSAGE,
  TOOL_RETRY,
  TOOL_TICKETS,
} from "./constants.ts";
import type { Supervisor } from "./supervisor.ts";
import { SupervisorError } from "./supervisor-error.ts";
import { cardExcerpt, excerpt, type Ticket } from "./ticket-model.ts";
import { hasCurrentResult, isOpen } from "./ticket-transitions.ts";
import type { TicketStore } from "./tickets.ts";
import { registerOrchestratorTool } from "./tool-guard.ts";
import { asData, withoutKey } from "./untrusted.ts";

/** One compact line per ticket for `super_agent_tickets`, quoting every untrusted value. */
function ticketLine(ticket: Ticket, key: string): string {
  const ended = isOpen(ticket) || ticket.outcome === null ? "" : `: ${ticket.outcome}`;
  const stage = `${ticket.stage}${ended}`;
  const issue = ticket.issue === null ? "" : ` | issue: ${asData(ticket.issue, key)}`;
  const question = ticket.question === null ? "" : ` | question: ${asData(ticket.question, key)}`;
  const result = hasCurrentResult(ticket) ? resultFields(ticket, key) : "";
  return `${ticket.id} [${stage}] ${asData(ticket.title, key)} (project: ${asData(ticket.projectName, key)})${issue}${question}${result}`;
}

/** Compact summary preview and delivery of a ticket; full text stays behind `super_agent_ticket_detail`. */
function resultFields(ticket: Ticket, key: string): string {
  const preview = cardExcerpt(ticket.summary);
  const truncated =
    preview !== null && ticket.summary !== null && preview.length < ticket.summary.trim().length;
  const summary =
    preview === null
      ? ""
      : ` | summary: ${asData(preview, key)}${truncated ? ` (call ${TOOL_DETAIL} for full text)` : ""}`;
  const delivery = ticket.delivery === null ? "" : ` | delivery: ${asData(ticket.delivery, key)}`;
  return `${summary}${delivery}`;
}

function registerTicketsTool({ bb, store }: TicketToolContext): void {
  registerOrchestratorTool(bb, store, {
    name: TOOL_TICKETS,
    description:
      "Show open tickets and the most recently closed ones. Use it to answer the user, never to wait for a worker.",
    presentation: {
      label: { pending: "Reading tickets", completed: "Read tickets" },
      suppress: true,
    },
    parameters: z.object({}),
    run() {
      const open = store.openTickets();
      const closed = store.recentlyClosed(MAX_CLOSED_TICKETS_LISTED);
      const line = (ticket: Ticket) => ticketLine(ticket, store.noticeKey);
      return [
        `Open (${open.length}):`,
        ...(open.length === 0 ? ["(none)"] : open.map(line)),
        `Recently closed (${closed.length}):`,
        ...(closed.length === 0 ? ["(none)"] : closed.map(line)),
      ].join("\n");
    },
  });
}

/** Checked before the store is read, so a malformed id never reaches a lookup. */
const ticketIdSchema = z.string().regex(TICKET_ID_PATTERN, "Ticket ids look like T-12.");

/** What a ticket tool needs; the full tool context of tools.ts satisfies it. */
interface TicketToolContext {
  bb: BbPluginApi;
  store: TicketStore;
  supervisor: Supervisor;
}

function registerMessageTool({ bb, store, supervisor }: TicketToolContext): void {
  registerOrchestratorTool(bb, store, {
    name: TOOL_MESSAGE,
    description:
      "Pass the user's follow-up or answer, in their own words, to the worker of an existing ticket. It wakes an idle worker, resumes a closed ticket, and restarts a ticket whose worker could not start.",
    presentation: { label: { pending: "Messaging worker", completed: "Messaged worker" } },
    parameters: z.object({
      ticketId: ticketIdSchema,
      text: z.string().trim().min(1).max(MAX_MESSAGE_LENGTH),
    }),
    async run({ ticketId, text }) {
      const ticket = await supervisor.message(ticketId, withoutKey(text, store.noticeKey));
      return `Delivered to ${ticket.id}; it is ${ticket.stage}.`;
    },
  });
}

function registerCloseTool({ bb, store, supervisor }: TicketToolContext): void {
  registerOrchestratorTool(bb, store, {
    name: TOOL_CLOSE,
    description: "Close a ticket that is finished or no longer wanted, and stop its worker.",
    presentation: { label: { pending: "Closing ticket", completed: "Closed ticket" } },
    parameters: z.object({ ticketId: ticketIdSchema }),
    async run({ ticketId }) {
      const ticket = await supervisor.close(ticketId);
      return `Closed ${ticket.id}.`;
    },
  });
}

function registerRetryTool({ bb, store, supervisor }: TicketToolContext): void {
  registerOrchestratorTool(bb, store, {
    name: TOOL_RETRY,
    description:
      "Try a failed or blocked ticket again, when the user asks for it. It runs a failed turn again, tells an idle worker to continue, or starts a new worker when the old one could not start.",
    presentation: { label: { pending: "Retrying ticket", completed: "Retried ticket" } },
    parameters: z.object({ ticketId: ticketIdSchema }),
    async run({ ticketId }) {
      const ticket = await supervisor.retry(ticketId);
      return `Trying ${ticket.id} again; it is ${ticket.stage}.`;
    },
  });
}

/** Renders one ticket's full stored fields as quoted data for on-demand orchestrator inspection. */
function formatTicketDetail(ticket: Ticket, key: string): string {
  const outcome = isOpen(ticket) || ticket.outcome === null ? "" : ` (${ticket.outcome})`;
  const lines = [
    `${ticket.id} [${ticket.stage}${outcome}]`,
    `Title: ${asData(ticket.title, key)}`,
    `Project: ${asData(ticket.projectName, key)}`,
    `Issue: ${asData(ticket.issue, key)}`,
    `Worker thread: ${asData(ticket.workerThreadId, key)}`,
    `Delivery: ${asData(ticket.delivery, key)}`,
    `Question: ${asData(ticket.question, key)}`,
    `Summary: ${asData(ticket.summary, key)}`,
    `Request: ${asData(excerpt(ticket.request, MAX_DETAIL_REQUEST_EXCERPT), key)}`,
  ];
  return lines.join("\n");
}

function registerDetailTool({ bb, store }: TicketToolContext): void {
  registerOrchestratorTool(bb, store, {
    name: TOOL_DETAIL,
    description:
      "Read the full stored summary, delivery, question, issue and request preview for one ticket.",
    presentation: {
      label: { pending: "Reading ticket details", completed: "Read ticket details" },
      suppress: true,
    },
    parameters: z.object({ ticketId: ticketIdSchema }),
    run({ ticketId }) {
      const ticket = store.ticket(ticketId);
      if (ticket === undefined) {
        throw new SupervisorError(`No ticket ${ticketId}.`);
      }
      return formatTicketDetail(ticket, store.noticeKey);
    },
  });
}

/** Registers every tool that inspects or acts on tickets. */
function registerTicketTools(context: TicketToolContext): void {
  registerTicketsTool(context);
  registerDetailTool(context);
  registerMessageTool(context);
  registerCloseTool(context);
  registerRetryTool(context);
}

export { registerTicketTools };
