/**
 * The orchestrator tools that act on one existing ticket: pass a message,
 * close it, try it again. Each is a thin door to the supervisor, which
 * owns the rules; the trust check comes from `registerOrchestratorTool`.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  MAX_MESSAGE_LENGTH,
  TICKET_ID_PATTERN,
  TOOL_CLOSE,
  TOOL_MESSAGE,
  TOOL_RETRY,
} from "./constants.ts";
import type { Supervisor } from "./supervisor.ts";
import type { TicketStore } from "./tickets.ts";
import { registerOrchestratorTool } from "./tool-guard.ts";
import { withoutKey } from "./untrusted.ts";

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

/** Registers every tool that acts on one existing ticket. */
function registerTicketTools(context: TicketToolContext): void {
  registerMessageTool(context);
  registerCloseTool(context);
  registerRetryTool(context);
}

export { registerTicketTools };
