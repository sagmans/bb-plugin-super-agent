/**
 * The plugin's RPC surface: what the UI may read and ask for. Every call
 * goes through the supervisor or the store, so the UI can do nothing that
 * the orchestrator's tools cannot.
 */

import { type BbPluginApi, defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { TICKET_ID_PATTERN } from "./constants.ts";
import type { Orchestrator } from "./orchestrator.ts";
import type { Supervisor } from "./supervisor.ts";
import { SupervisorError } from "./supervisor-error.ts";
import { PERSON_STAGES, TICKET_STAGES } from "./ticket-model.ts";
import type { TicketStore } from "./tickets.ts";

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
  ticket_retry: {
    input: z.object({ ticketId: z.string().regex(TICKET_ID_PATTERN) }),
    // `reason` says why a retry was refused, in words safe to show the user.
    output: z.object({ retried: z.boolean(), reason: z.string().nullable() }),
  },
});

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
    ticket_retry: async ({ ticketId }) => {
      try {
        await supervisor.retry(ticketId);
        return { retried: true, reason: null };
      } catch (cause) {
        // A refusal (wrong stage, busy ticket, worker out of reach) is an answer, not a server fault.
        if (cause instanceof SupervisorError) {
          return { retried: false, reason: cause.message };
        }
        throw cause;
      }
    },
  });
}

export { openTicketViews, registerRpc, rpcContract, type TicketView };
