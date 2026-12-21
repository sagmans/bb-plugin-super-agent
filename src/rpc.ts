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
  BB_ENTITY_ID_PATTERN,
  MAX_MESSAGE_LENGTH,
  RPC_REFUSAL_CODE,
  TICKET_REF_PATTERN,
} from "./constants.ts";
import type { Orchestrator } from "./orchestrator.ts";
import { sessionAttachmentsSchema } from "./session-attachments.ts";
import { NOTICE_MODES } from "./settings-constants.ts";
import type { Supervisor } from "./supervisor.ts";
import { SupervisorError } from "./supervisor-error.ts";
import type { TicketStore } from "./tickets.ts";
import { withoutKey } from "./untrusted.ts";
import {
  openTicketViews,
  recentClosedViews,
  sessionViewSchema,
  sessionViews,
  ticketViewSchema,
} from "./views.ts";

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
  sessions: z.array(sessionViewSchema),
  working: z.number(),
  maxWorkers: z.number(),
  orchestratorThreadId: z.string().nullable(),
  noticeMode: z.enum(NOTICE_MODES),
  context: orchestratorContextViewSchema.nullable(),
});
type InboxState = z.infer<typeof inboxStateSchema>;

const CONTEXT_ACTIONS = ["compact", "clear"] as const;
const threadIdSchema = z.string().regex(BB_ENTITY_ID_PATTERN);

const rpcContract = defineRpcContract({
  ensure_orchestrator: {
    input: z.null(),
    output: z.object({ threadId: z.string() }),
  },
  session_create: {
    input: z.object({
      prompt: z.string().trim().min(1).max(MAX_MESSAGE_LENGTH),
      attachments: sessionAttachmentsSchema.default([]),
    }),
    output: z.object({ threadId: z.string(), title: z.string() }),
  },
  session_archive: {
    input: z.object({ threadId: threadIdSchema }),
    output: z.object({ ok: z.boolean(), reason: z.string().nullable() }),
  },
  session_unarchive: {
    input: z.object({ threadId: threadIdSchema }),
    output: z.object({ ok: z.boolean(), reason: z.string().nullable() }),
  },
  session_context: {
    input: z.object({ threadId: threadIdSchema }),
    output: z.object({ context: orchestratorContextViewSchema.nullable() }),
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
    // `force` closes an accepted result without finishing its Linear issues.
    input: z.object({
      ticketId: z.string().regex(TICKET_REF_PATTERN),
      force: z.boolean().optional(),
    }),
    // `accepted`: the ticket stays open while its worker finishes its Linear issues.
    output: z.object({ closed: z.boolean(), accepted: z.boolean() }),
  },
  ticket_retry: {
    input: z.object({ ticketId: z.string().regex(TICKET_REF_PATTERN) }),
    // `reason` says why a retry was refused, in words safe to show the user.
    output: z.object({ retried: z.boolean(), reason: z.string().nullable() }),
  },
  orchestrator_context_action: {
    input: z.object({
      action: z.enum(CONTEXT_ACTIONS),
      threadId: threadIdSchema.optional(),
    }),
    output: z.object({ ok: z.boolean(), reason: z.string().nullable() }),
  },
});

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

/** Converts expected domain refusals into RPC conflict refusals while rethrowing unexpected errors. */
async function withRefusal<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (cause) {
    if (cause instanceof SupervisorError) {
      throw refusalOf(cause);
    }
    throw cause;
  }
}

/** Runs an RPC mutation that returns `{ ok, reason }` when refused by SupervisorError. */
async function runAction(
  work: () => Promise<void>,
): Promise<{ ok: boolean; reason: string | null }> {
  try {
    await work();
    return { ok: true, reason: null };
  } catch (cause) {
    if (cause instanceof SupervisorError) {
      return { ok: false, reason: cause.message };
    }
    throw cause;
  }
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
    ensure_orchestrator: () => withRefusal(async () => ({ threadId: await orchestrator.ensure() })),
    session_create: ({ prompt, attachments }) =>
      withRefusal(async () => {
        const session = await orchestrator.createSession(prompt, attachments);
        return { threadId: session.threadId, title: session.title };
      }),
    session_archive: ({ threadId }) => runAction(() => orchestrator.archiveSession(threadId)),
    session_unarchive: ({ threadId }) => runAction(() => orchestrator.unarchiveSession(threadId)),
    session_context: async ({ threadId }) => ({
      context: await orchestrator.readContext(threadId),
    }),
    tickets_list: () => Promise.resolve({ tickets: openTicketViews(store) }),
    inbox_state: async () => ({
      open: openTicketViews(store),
      closed: recentClosedViews(store),
      sessions: sessionViews(store),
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
    ticket_close: async ({ ticketId, force }) => {
      try {
        const result = await supervisor.close(ticketId, { force });
        return { closed: result.kind === "closed", accepted: result.kind === "accepting" };
      } catch (cause) {
        if (cause instanceof SupervisorError) {
          return { closed: false, accepted: false };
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
    orchestrator_context_action: ({ action, threadId }) =>
      runAction(async () => {
        await orchestrator.applyContextAction(action, threadId);
      }),
  });
}

export { type InboxState, type OrchestratorContextViewDto, registerRpc, rpcContract };
