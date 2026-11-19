/**
 * The plugin's RPC surface: what the UI may read and ask for. Every call
 * goes through the supervisor, orchestrator, or store, so the UI enforces
 * the same bounds and state rules as the agent tools.
 */

import {
  type BbPluginApi,
  defineRpcContract,
  experimental_PluginRpcRefusal as PluginRpcRefusal,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  INBOX_MAX_CLOSED_SHOWN,
  MAX_MESSAGE_LENGTH,
  NOTICE_MODES,
  RPC_REFUSAL_CODE,
  TICKET_REF_PATTERN,
} from "./constants.ts";
import type { Orchestrator } from "./orchestrator.ts";
import type { Supervisor } from "./supervisor.ts";
import { SupervisorError } from "./supervisor-error.ts";
import { canRetry } from "./ticket-claims.ts";
import {
  PERSON_STAGES,
  TICKET_OUTCOMES,
  TICKET_STAGES,
  type Ticket,
  ticketDisplayKey,
} from "./ticket-model.ts";
import type { TicketStore } from "./tickets.ts";
import { withoutKey } from "./untrusted.ts";

/** What the UI needs per ticket; the full request stays server-side to keep list payloads small. */
const ticketViewSchema = z.object({
  id: z.string(),
  displayKey: z.string(),
  title: z.string(),
  projectName: z.string(),
  stage: z.enum(TICKET_STAGES),
  outcome: z.enum(TICKET_OUTCOMES).nullable(),
  needsPerson: z.boolean(),
  // Decided here, so the UI shows the retry button by the server's own rule.
  canRetry: z.boolean(),
  summary: z.string().nullable(),
  question: z.string().nullable(),
  delivery: z.string().nullable(),
  issue: z.string().nullable(),
  issues: z.array(z.string()),
  workerThreadId: z.string().nullable(),
  updatedAt: z.number(),
});
type TicketView = z.infer<typeof ticketViewSchema>;

const orchestratorContextViewSchema = z.object({
  usedTokens: z.number(),
  contextWindowTokens: z.number(),
  autoCompactAtTokens: z.number().nullable(),
  percentUsed: z.number(),
});
type OrchestratorContextViewDto = z.infer<typeof orchestratorContextViewSchema>;

const inboxStateSchema = z.object({
  open: z.array(ticketViewSchema),
  closed: z.array(ticketViewSchema),
  working: z.number(),
  maxWorkers: z.number(),
  orchestratorThreadId: z.string().nullable(),
  noticeMode: z.enum(NOTICE_MODES),
  context: orchestratorContextViewSchema.nullable(),
});
type InboxState = z.infer<typeof inboxStateSchema>;

const CONTEXT_ACTIONS = ["compact", "clear"] as const;

const rpcContract = defineRpcContract({
  ensure_orchestrator: {
    input: z.null(),
    output: z.object({ threadId: z.string() }),
  },
  tickets_list: {
    input: z.null(),
    output: z.object({ tickets: z.array(ticketViewSchema) }),
  },
  inbox_state: {
    input: z.null(),
    output: inboxStateSchema,
  },
  ticket_reply: {
    input: z.object({
      ticketId: z.string().regex(TICKET_REF_PATTERN),
      text: z.string().trim().min(1).max(MAX_MESSAGE_LENGTH),
    }),
    output: z.object({ delivered: z.boolean(), reason: z.string().nullable() }),
  },
  ticket_close: {
    input: z.object({ ticketId: z.string().regex(TICKET_REF_PATTERN) }),
    output: z.object({ closed: z.boolean() }),
  },
  ticket_retry: {
    input: z.object({ ticketId: z.string().regex(TICKET_REF_PATTERN) }),
    // `reason` says why a retry was refused, in words safe to show the user.
    output: z.object({ retried: z.boolean(), reason: z.string().nullable() }),
  },
  orchestrator_context_action: {
    input: z.object({ action: z.enum(CONTEXT_ACTIONS) }),
    output: z.object({ ok: z.boolean(), reason: z.string().nullable() }),
  },
});

/** Projects one stored ticket into the bounded view shared by RPC and CLI. */
function ticketViewOf(ticket: Ticket): TicketView {
  return {
    id: ticket.id,
    displayKey: ticketDisplayKey(ticket),
    title: ticket.title,
    projectName: ticket.projectName,
    stage: ticket.stage,
    outcome: ticket.outcome,
    needsPerson: PERSON_STAGES.has(ticket.stage),
    canRetry: canRetry(ticket),
    summary: ticket.summary,
    question: ticket.question,
    delivery: ticket.delivery,
    issue: ticket.issue,
    issues: [...ticket.issues],
    workerThreadId: ticket.workerThreadId,
    updatedAt: ticket.updatedAt,
  };
}

/** Shared by the RPC and the CLI so the UI and the operator see the same open tickets. */
function openTicketViews(store: TicketStore): TicketView[] {
  return store.openTickets().map(ticketViewOf);
}

/** Recent closed tickets, newest first, for the Triage Inbox history view. */
function recentClosedViews(store: TicketStore): TicketView[] {
  return store.recentlyClosed(INBOX_MAX_CLOSED_SHOWN).slice().reverse().map(ticketViewOf);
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

/** Dependencies needed to answer all RPC calls. */
interface RpcDeps {
  bb: BbPluginApi;
  store: TicketStore;
  orchestrator: Orchestrator;
  supervisor: Supervisor;
  maxWorkers: () => number;
}

function registerRpc({ bb, store, orchestrator, supervisor, maxWorkers }: RpcDeps) {
  bb.rpc.register(rpcContract, {
    ensure_orchestrator: async () => {
      try {
        return { threadId: await orchestrator.ensure() };
      } catch (cause) {
        if (cause instanceof SupervisorError) {
          throw refusalOf(cause);
        }
        throw cause;
      }
    },
    tickets_list: () => Promise.resolve({ tickets: openTicketViews(store) }),
    inbox_state: async () => ({
      open: openTicketViews(store),
      closed: recentClosedViews(store),
      working: store.workingTickets().length,
      maxWorkers: maxWorkers(),
      orchestratorThreadId: store.orchestratorThreadId,
      noticeMode: orchestrator.currentNoticeMode(),
      context: await orchestrator.readContext(),
    }),
    ticket_reply: async ({ ticketId, text }) => {
      try {
        await supervisor.message(ticketId, withoutKey(text, store.noticeKey));
        return { delivered: true, reason: null };
      } catch (cause) {
        if (cause instanceof SupervisorError) {
          return { delivered: false, reason: cause.message };
        }
        throw cause;
      }
    },
    ticket_close: async ({ ticketId }) => {
      try {
        await supervisor.close(ticketId);
        return { closed: true };
      } catch (cause) {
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
        if (cause instanceof SupervisorError) {
          return { retried: false, reason: cause.message };
        }
        throw cause;
      }
    },
    orchestrator_context_action: async ({ action }) => {
      try {
        await orchestrator.applyContextAction(action);
        return { ok: true, reason: null };
      } catch (cause) {
        if (cause instanceof SupervisorError) {
          return { ok: false, reason: cause.message };
        }
        throw cause;
      }
    },
  });
}

export {
  type InboxState,
  type OrchestratorContextViewDto,
  openTicketViews,
  registerRpc,
  rpcContract,
  type TicketView,
  ticketViewOf,
};
