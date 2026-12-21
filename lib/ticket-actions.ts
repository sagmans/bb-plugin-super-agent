/**
 * RPC mutation hooks and builders for Super Agent ticket and session actions.
 * Kept separate from `lib/tickets.ts` so view hooks and labels stay focused
 * and below file-size limits without barrel shims.
 */

import { useRpc } from "@get-bb/plugin-sdk/app";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useMemo } from "react";
import type { ContextAction } from "../src/orchestrator-context.ts";
import type { rpcContract } from "../src/rpc.ts";
import type { SessionAttachment } from "../src/session-attachments.ts";
import { clearActionError, messageOf, reportActionError } from "./action-errors.ts";
import { refreshInboxNow, requestInbox } from "./ticket-store.ts";

/** Result returned when creating a new hidden Super Agent session from the bare draft composer. */
interface CreatedSession {
  threadId: string;
  title: string;
}

/** All ticket, session, and orchestrator actions exposed to the UI. */
interface TicketActions {
  /** `force` closes an accepted result without finishing its Linear issues. */
  close: (ticketId: string, force?: boolean) => Promise<boolean>;
  retry: (ticketId: string) => Promise<boolean>;
  reply: (ticketId: string, text: string) => Promise<boolean>;
  createSession: (
    prompt: string,
    attachments?: readonly SessionAttachment[],
  ) => Promise<CreatedSession | null>;
  archiveSession: (threadId: string) => Promise<boolean>;
  unarchiveSession: (threadId: string) => Promise<boolean>;
  contextAction: (action: ContextAction, threadId?: string) => Promise<boolean>;
}

type PluginRpc = ReturnType<typeof useRpc<typeof rpcContract>>;

async function runOkAction(
  rpc: PluginRpc,
  work: () => Promise<{ ok: boolean; reason: string | null }>,
  fallbackError: string,
): Promise<boolean> {
  try {
    const result = await work();
    if (result.ok) {
      clearActionError();
      requestInbox(rpc);
      return true;
    }
    reportActionError(result.reason ?? fallbackError);
    return false;
  } catch (cause) {
    reportActionError(`${fallbackError}: ${messageOf(cause)}`);
    return false;
  }
}

function buildTicketLifecycleActions(
  rpc: PluginRpc,
): Pick<TicketActions, "close" | "retry" | "reply"> {
  return {
    close: async (ticketId, force = false) => {
      try {
        const result = await rpc.call("ticket_close", { ticketId, force });
        if (!(result.closed || result.accepted)) {
          reportActionError(`Could not close ${ticketId}. Look at it again and retry.`);
          return false;
        }
        clearActionError();
        return true;
      } catch (cause) {
        reportActionError(`Could not close ${ticketId}: ${messageOf(cause)}`);
        return false;
      }
    },
    retry: async (ticketId) => {
      try {
        const result = await rpc.call("ticket_retry", { ticketId });
        if (result.retried) {
          clearActionError();
          return true;
        }
        reportActionError(result.reason ?? `Could not try ${ticketId} again.`);
        return false;
      } catch (cause) {
        reportActionError(`Could not try ${ticketId} again: ${messageOf(cause)}`);
        return false;
      }
    },
    reply: async (ticketId, text) => {
      try {
        const result = await rpc.call("ticket_reply", { ticketId, text });
        if (result.delivered) {
          clearActionError();
          return true;
        }
        reportActionError(result.reason ?? `Could not reply to ${ticketId}.`);
        return false;
      } catch (cause) {
        reportActionError(`Could not reply to ${ticketId}: ${messageOf(cause)}`);
        return false;
      }
    },
  };
}

function buildSessionActions(
  rpc: PluginRpc,
): Pick<TicketActions, "createSession" | "archiveSession" | "unarchiveSession" | "contextAction"> {
  return {
    createSession: async (prompt, attachments = []) => {
      try {
        const created = await rpc.call("session_create", { prompt, attachments: [...attachments] });
        clearActionError();
        await refreshInboxNow(rpc);
        return created;
      } catch (cause) {
        reportActionError(`Could not start a new Super Agent thread: ${messageOf(cause)}`);
        return null;
      }
    },
    archiveSession: (threadId) =>
      runOkAction(
        rpc,
        () => rpc.call("session_archive", { threadId }),
        "Could not archive Super Agent thread",
      ),
    unarchiveSession: (threadId) =>
      runOkAction(
        rpc,
        () => rpc.call("session_unarchive", { threadId }),
        "Could not restore Super Agent thread",
      ),
    contextAction: (action, threadId) =>
      runOkAction(
        rpc,
        () =>
          rpc.call(
            "orchestrator_context_action",
            threadId === undefined ? { action } : { action, threadId },
          ),
        `Could not ${action} chat context`,
      ),
  };
}

function buildTicketActions(rpc: PluginRpc): TicketActions {
  return {
    ...buildTicketLifecycleActions(rpc),
    ...buildSessionActions(rpc),
  };
}

/**
 * RPC wrappers that surface refusals through the shared action error banner
 * and return whether the call succeeded so inline inputs know when to clear.
 */
function useTicketActions(): TicketActions {
  const rpc = useRpc<typeof rpcContract>();
  return useMemo(() => buildTicketActions(rpc), [rpc]);
}

export { type CreatedSession, type TicketActions, useTicketActions };
