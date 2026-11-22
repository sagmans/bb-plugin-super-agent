/**
 * The orchestrator tools that act on one existing ticket: pass a message,
 * close it, try it again. Each is a thin door to the supervisor, which
 * owns the rules; the trust check comes from `registerOrchestratorTool`.
 */

import type { BbPluginApi, PluginAgentToolSelection } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  ISSUE_ID_EXAMPLE,
  MAX_CLOSED_TICKETS_LISTED,
  MAX_DETAIL_REQUEST_EXCERPT,
  MAX_MESSAGE_LENGTH,
  TICKET_REF_PATTERN,
  TOOL_CLOSE,
  TOOL_DETAIL,
  TOOL_MESSAGE,
  TOOL_RETRY,
  TOOL_TICKETS,
} from "./constants.ts";
import type { Supervisor } from "./supervisor.ts";
import { closeResultText, formatTicketLine, workerThreadRef } from "./ticket-format.ts";
import { excerpt, type Ticket, ticketLabel } from "./ticket-model.ts";
import { requireTicket } from "./ticket-refs.ts";
import { isOpen } from "./ticket-transitions.ts";
import type { TicketStore } from "./tickets.ts";
import { type OrchestratorAuthorizer, registerOrchestratorTool } from "./tool-guard.ts";
import { asData, withoutKey } from "./untrusted.ts";

function registerTicketsTool({
  bb,
  store,
  orchestrator,
}: TicketToolContext): PluginAgentToolSelection {
  return registerOrchestratorTool(bb, orchestrator, {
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
      const line = (ticket: Ticket) =>
        formatTicketLine(ticket, store.noticeKey, {
          includePreview: true,
          includeDetailHint: true,
        });
      return [
        `Open (${open.length}):`,
        ...(open.length === 0 ? ["(none)"] : open.map(line)),
        `Recently closed (${closed.length}):`,
        ...(closed.length === 0 ? ["(none)"] : closed.map(line)),
      ].join("\n");
    },
  });
}

/** Accepts either an internal `T-n` id or a linked Linear issue id before touching the store. */
const ticketIdSchema = z
  .string()
  .trim()
  .regex(
    TICKET_REF_PATTERN,
    `Ticket ids look like T-12 or a Linear id such as ${ISSUE_ID_EXAMPLE}.`,
  )
  .describe(`Ticket id (T-12) or linked Linear issue id (${ISSUE_ID_EXAMPLE}).`);

/** What a ticket tool needs; the full tool context of tools.ts satisfies it. */
interface TicketToolContext {
  bb: BbPluginApi;
  store: TicketStore;
  orchestrator: OrchestratorAuthorizer;
  supervisor: Supervisor;
}

function registerMessageTool({
  bb,
  store,
  orchestrator,
  supervisor,
}: TicketToolContext): PluginAgentToolSelection {
  return registerOrchestratorTool(bb, orchestrator, {
    name: TOOL_MESSAGE,
    description:
      "Pass the user's follow-up or answer, in their own words, to the worker of an existing ticket (by T-n or Linear issue id). It wakes an idle worker, resumes a closed ticket, and restarts a ticket whose worker could not start.",
    presentation: { label: { pending: "Messaging worker", completed: "Messaged worker" } },
    parameters: z.object({
      ticketId: ticketIdSchema,
      text: z.string().trim().min(1).max(MAX_MESSAGE_LENGTH),
    }),
    async run({ ticketId, text }) {
      const ticket = await supervisor.message(ticketId, withoutKey(text, store.noticeKey));
      return `Delivered to ${ticketLabel(ticket)}; it is ${ticket.stage}.`;
    },
  });
}

function registerCloseTool({
  bb,
  orchestrator,
  supervisor,
}: TicketToolContext): PluginAgentToolSelection {
  return registerOrchestratorTool(bb, orchestrator, {
    name: TOOL_CLOSE,
    description:
      "Close a ticket (by T-n or Linear issue id) that is finished or no longer wanted, and stop its worker. Closing a ready ticket accepts it: if a linked Linear issue is not finished, the ticket stays open and its worker is asked to finish the issue first.",
    presentation: { label: { pending: "Closing ticket", completed: "Closed ticket" } },
    parameters: z.object({
      ticketId: ticketIdSchema,
      force: z
        .boolean()
        .optional()
        .describe("Only when the user says to close without finishing the ticket's Linear issues."),
    }),
    async run({ ticketId, force }) {
      return closeResultText(await supervisor.close(ticketId, { force }));
    },
  });
}

function registerRetryTool({
  bb,
  orchestrator,
  supervisor,
}: TicketToolContext): PluginAgentToolSelection {
  return registerOrchestratorTool(bb, orchestrator, {
    name: TOOL_RETRY,
    description:
      "Try a failed or blocked ticket (by T-n or Linear issue id) again, when the user asks for it. It runs a failed turn again, tells an idle worker to continue, or starts a new worker when the old one could not start.",
    presentation: { label: { pending: "Retrying ticket", completed: "Retried ticket" } },
    parameters: z.object({ ticketId: ticketIdSchema }),
    async run({ ticketId }) {
      const ticket = await supervisor.retry(ticketId);
      return `Trying ${ticketLabel(ticket)} again; it is ${ticket.stage}.`;
    },
  });
}

/** Renders one ticket's full stored fields as quoted data for on-demand orchestrator inspection. */
function formatTicketDetail(ticket: Ticket, key: string): string {
  const outcome = isOpen(ticket) || ticket.outcome === null ? "" : ` (${ticket.outcome})`;
  const issuesValue =
    ticket.issues.length === 0
      ? asData(null, key)
      : ticket.issues.map((id) => asData(id, key)).join(", ");
  const relatedValue =
    ticket.relatedThreads.length === 0
      ? asData(null, key)
      : ticket.relatedThreads.map((id) => asData(id, key)).join(", ");
  const lines = [
    `${ticketLabel(ticket)} [${ticket.stage}${outcome}]`,
    `Title: ${asData(ticket.title, key)}`,
    `Project: ${asData(ticket.projectName, key)}`,
    `Issues: ${issuesValue}`,
    `Worker thread: ${workerThreadRef(ticket, key) ?? asData(null, key)}`,
    `Related threads: ${relatedValue}`,
    `Delivery: ${asData(ticket.delivery, key)}`,
    `Question: ${asData(ticket.question, key)}`,
    `Summary: ${asData(ticket.summary, key)}`,
    `Request: ${asData(excerpt(ticket.request, MAX_DETAIL_REQUEST_EXCERPT), key)}`,
  ];
  return lines.join("\n");
}

function registerDetailTool({
  bb,
  store,
  orchestrator,
}: TicketToolContext): PluginAgentToolSelection {
  return registerOrchestratorTool(bb, orchestrator, {
    name: TOOL_DETAIL,
    description:
      "Read the full stored summary, delivery, question, issues and request preview for one ticket (by T-n or Linear issue id).",
    presentation: {
      label: { pending: "Reading ticket details", completed: "Read ticket details" },
      suppress: true,
    },
    parameters: z.object({ ticketId: ticketIdSchema }),
    run({ ticketId }) {
      const ticket = requireTicket(store, ticketId);
      return formatTicketDetail(ticket, store.noticeKey);
    },
  });
}

/** Registers every tool that inspects or acts on tickets and returns their selections. */
function registerTicketTools(context: TicketToolContext): PluginAgentToolSelection[] {
  return [
    registerTicketsTool(context),
    registerDetailTool(context),
    registerMessageTool(context),
    registerCloseTool(context),
    registerRetryTool(context),
  ];
}

export { registerTicketTools };
