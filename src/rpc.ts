/**
 * The plugin's RPC surface: what the UI may read and ask for. Every call
 * goes through the supervisor or the store, so the UI can do nothing that
 * the orchestrator's tools cannot.
 */

import {
  type BbPluginApi,
  defineRpcContract,
  experimental_PluginRpcRefusal as PluginRpcRefusal,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { RPC_REFUSAL_CODE, TICKET_ID_PATTERN } from "./constants.ts";
import type { Orchestrator } from "./orchestrator.ts";
import type { Supervisor } from "./supervisor.ts";
import { SupervisorError } from "./supervisor-error.ts";
import { canRetry } from "./ticket-claims.ts";
import { PERSON_STAGES, TICKET_STAGES } from "./ticket-model.ts";
import type { TicketStore } from "./tickets.ts";

/** What the UI needs per ticket; the request stays server-side to keep payloads small. */
const ticketViewSchema = z.object({
  id: z.string(),
  title: z.string(),
  projectName: z.string(),
  stage: z.enum(TICKET_STAGES),
  needsPerson: z.boolean(),
  // Decided here, so the UI shows the retry button by the server's own rule.
  canRetry: z.boolean(),
  summary: z.string().nullable(),
  question: z.string().nullable(),
  delivery: z.string().nullable(),
  issue: z.string().nullable(),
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

/** Shared by the RPC and the CLI so the UI and the operator see the same tickets. */
function openTicketViews(store: TicketStore): TicketView[] {
  return store.openTickets().map((ticket) => ({
    id: ticket.id,
    title: ticket.title,
    projectName: ticket.projectName,
    stage: ticket.stage,
    needsPerson: PERSON_STAGES.has(ticket.stage),
    canRetry: canRetry(ticket),
    summary: ticket.summary,
    question: ticket.question,
    delivery: ticket.delivery,
    issue: ticket.issue,
    workerThreadId: ticket.workerThreadId,
    updatedAt: ticket.updatedAt,
  }));
}

/**
 * A supervisor refusal as bb's RPC refusal. The SDK's class takes no
 * cause, so it is set on the object, and the chain stays whole for
 * whoever reads the error.
 */
function refusalOf(cause: SupervisorError): PluginRpcRefusal {
  const refusal = new PluginRpcRefusal({ code: RPC_REFUSAL_CODE, message: cause.message });
  refusal.cause = cause;
  return refusal;
}

function registerRpc(
  bb: BbPluginApi,
  store: TicketStore,
  orchestrator: Orchestrator,
  supervisor: Supervisor,
) {
  bb.rpc.register(rpcContract, {
    ensure_orchestrator: async () => {
      try {
        return { threadId: await orchestrator.ensure() };
      } catch (cause) {
        // A chat that bb would not start is an answer the user must read,
        // with its reason. A refusal carries the message to the UI; any
        // other error would count as a plugin crash in bb.
        if (cause instanceof SupervisorError) {
          throw refusalOf(cause);
        }
        throw cause;
      }
    },
    // The contract expects a promise; the data is already in memory.
    tickets_list: () => Promise.resolve({ tickets: openTicketViews(store) }),
    ticket_close: async ({ ticketId }) => {
      try {
        await supervisor.close(ticketId);
        return { closed: true };
      } catch (cause) {
        // An unknown ticket is a stale list in the UI, not a server fault.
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
