/**
 * Shared hooks, labels, and actions for every Super Agent UI surface.
 * All mutations go through the plugin's RPC so the UI enforces the exact
 * same rules and bounds as the agent tools.
 */

import {
  type ExperimentalBadge,
  type ExperimentalPageTitle,
  type ExperimentalThreadContextSegmentInput,
  type ExperimentalThreadRowMetadataDataInput,
  experimental_useThreadContextKind,
  type PluginNavPanelProps,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import {
  INBOX_PANEL_TITLE,
  REALTIME_CONNECTED,
  TICKETS_CHANGED_CHANNEL,
} from "../src/constants.ts";
import type { NoticeMode } from "../src/notice-outbox.ts";
import type { ContextAction } from "../src/orchestrator-context.ts";
import type { rpcContract } from "../src/rpc.ts";
import type { SessionAttachment } from "../src/session-attachments.ts";
import type { SessionView, TicketView } from "../src/views.ts";
import { clearActionError, messageOf, reportActionError } from "./action-errors.ts";
import { parseSuperAgentRoute } from "./session-routes.ts";
import {
  currentInbox,
  type InboxSnapshot,
  refreshInboxNow,
  requestInbox,
  subscribeInbox,
} from "./ticket-store.ts";

/** Plain stage names shown in badges and rows; never expose raw internal stage ids. */
const STAGE_LABEL: Record<TicketView["stage"], string> = {
  queued: "Queued",
  working: "Working",
  "needs-answer": "Needs answer",
  ready: "Ready for review",
  blocked: "Blocked",
  failed: "Failed",
  done: "Closed",
};

/** Plain outcome labels for closed tickets in the Triage Inbox history view. */
const OUTCOME_LABEL: Record<NonNullable<TicketView["outcome"]>, string> = {
  completed: "Completed",
  dropped: "Dropped",
  stopped: "Stopped",
};

/** Plain labels for the configured chat notice delivery mode. */
const NOTICE_MODE_LABEL: Record<NoticeMode, string> = {
  batched: "Batched notices",
  "inbox-only": "Inbox only",
  immediate: "Immediate notices",
};

/** Urgency rank for sorting Needs-you tickets: questions first, then failures/blockers, then review. */
const STAGE_URGENCY: Record<TicketView["stage"], number> = {
  "needs-answer": 0,
  failed: 1,
  blocked: 2,
  ready: 3,
  working: 4,
  queued: 5,
  done: 6,
};

const HTTP_URL_PATTERN = /^https?:\/\/\S+$/iu;
const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;

const retryLabel = (ticketId: string) => `Try ${ticketId} again`;
const closeLabel = (ticketId: string) => `Close ${ticketId}`;
const acceptLabel = (ticketId: string) => `Accept ${ticketId}`;
const stopLabel = (ticketId: string) => `Stop ${ticketId}`;

/** True when a delivery string is a direct HTTP(S) URL suitable for `UrlLink`. */
function isHttpUrl(value: string): boolean {
  return HTTP_URL_PATTERN.test(value.trim());
}

/** Compact relative age label for ticket cards without pulling in a date library. */
function formatRelativeTime(timestampMs: number): string {
  const minutes = Math.max(0, Math.floor((Date.now() - timestampMs) / MS_PER_MINUTE));
  if (minutes < 1) {
    return "just now";
  }
  if (minutes < MINUTES_PER_HOUR) {
    return `${minutes}m ago`;
  }
  const hours = Math.floor(minutes / MINUTES_PER_HOUR);
  if (hours < HOURS_PER_DAY) {
    return `${hours}h ago`;
  }
  return `${Math.floor(hours / HOURS_PER_DAY)}d ago`;
}

/** Sorts Needs-you tickets by urgency, then newest update first. */
function compareByUrgency(left: TicketView, right: TicketView): number {
  const diff = STAGE_URGENCY[left.stage] - STAGE_URGENCY[right.stage];
  return diff === 0 ? right.updatedAt - left.updatedAt : diff;
}

/** Subscribes to the shared `inbox_state` store and refreshes on realtime updates and reconnects. */
function useInbox(): InboxSnapshot & { refresh: () => void } {
  const rpc = useRpc<typeof rpcContract>();
  const refresh = useCallback(() => requestInbox(rpc), [rpc]);
  const connected = useRealtimeConnectionState() === REALTIME_CONNECTED;
  useEffect(refresh, [refresh]);
  useEffect(() => {
    if (connected) {
      refresh();
    }
  }, [connected, refresh]);
  useRealtime(TICKETS_CHANGED_CHANNEL, refresh);
  const snapshot = useSyncExternalStore(subscribeInbox, currentInbox);
  return { ...snapshot, refresh };
}

/** Narrow view of open tickets for compact surfaces (sidebar footer, row badges, header buttons). */
function useTickets(): { tickets: TicketView[] | null; error: string | null } {
  const { inbox, error } = useInbox();
  return { tickets: inbox?.open ?? null, error };
}

/** Active and archived hidden Super Agent threads derived from the shared inbox snapshot. */
function useSessions(): {
  sessions: SessionView[] | null;
  activeSessions: SessionView[];
  archivedSessions: SessionView[];
  error: string | null;
} {
  const { inbox, error } = useInbox();
  return useMemo(() => {
    const sessions = inbox?.sessions ?? null;
    if (sessions === null) {
      return { sessions: null, activeSessions: [], archivedSessions: [], error };
    }
    const activeSessions: SessionView[] = [];
    const archivedSessions: SessionView[] = [];
    for (const session of sessions) {
      if (session.archivedAt === null) {
        activeSessions.push(session);
      } else {
        archivedSessions.push(session);
      }
    }
    return { sessions, activeSessions, archivedSessions, error };
  }, [inbox?.sessions, error]);
}

/** Navigation rail / list badge for the Triage Inbox panel; null when nothing needs the user. */
function useTriageBadge(): ExperimentalBadge | null {
  const { tickets } = useTickets();
  if (tickets === null) {
    return null;
  }
  const waiting = tickets.filter((ticket) => ticket.needsPerson);
  if (waiting.length === 0) {
    return null;
  }
  const urgent = waiting.some((ticket) => ticket.stage === "failed" || ticket.stage === "blocked");
  const noun = waiting.length === 1 ? "ticket needs" : "tickets need";
  return {
    count: waiting.length,
    tone: urgent ? "critical" : "warning",
    label: `${waiting.length} Super Agent ${noun} you`,
  };
}

/** Dynamic navPanel title and browser window title synchronized with the active Super Agent route. */
function useSuperAgentPageTitle({ subPath }: PluginNavPanelProps): ExperimentalPageTitle | null {
  const { sessions } = useSessions();
  const route = parseSuperAgentRoute(subPath);
  if (route.kind === "new") {
    return {
      title: "New thread",
      windowTitle: `New ${INBOX_PANEL_TITLE} Thread`,
    };
  }
  if (route.kind === "thread") {
    const session = sessions?.find((candidate) => candidate.threadId === route.threadId);
    const title = session?.title ?? "Thread";
    return {
      title,
      windowTitle: `${title} — ${INBOX_PANEL_TITLE}`,
    };
  }
  return null;
}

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

function buildTicketActions(rpc: PluginRpc): TicketActions {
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

/**
 * RPC wrappers that surface refusals through the shared action error banner
 * and return whether the call succeeded so inline inputs know when to clear.
 */
function useTicketActions(): TicketActions {
  const rpc = useRpc<typeof rpcContract>();
  return useMemo(() => buildTicketActions(rpc), [rpc]);
}

/** Shared app-wide map of open tickets by worker thread id for sidebar row metadata. */
function useTicketRowData(
  _input: ExperimentalThreadRowMetadataDataInput,
): ReadonlyMap<string, TicketView> {
  const { tickets } = useTickets();
  return useMemo(() => {
    const byWorker = new Map<string, TicketView>();
    for (const ticket of tickets ?? []) {
      if (ticket.workerThreadId !== null) {
        byWorker.set(ticket.workerThreadId, ticket);
      }
    }
    return byWorker;
  }, [tickets]);
}

/** Shows the composer banner segment only for worker threads when BB is not already drawing the context card. */
function useTicketContextSegmentVisible({
  threadId,
}: ExperimentalThreadContextSegmentInput): boolean {
  const kind = experimental_useThreadContextKind();
  const { tickets } = useTickets();
  return useMemo(() => {
    if (kind !== "banner") {
      return false;
    }
    return tickets?.some((ticket) => ticket.workerThreadId === threadId) ?? false;
  }, [kind, tickets, threadId]);
}

export {
  acceptLabel,
  type CreatedSession,
  closeLabel,
  compareByUrgency,
  formatRelativeTime,
  isHttpUrl,
  NOTICE_MODE_LABEL,
  OUTCOME_LABEL,
  retryLabel,
  STAGE_LABEL,
  stopLabel,
  type TicketActions,
  useInbox,
  useSessions,
  useSuperAgentPageTitle,
  useTicketActions,
  useTicketContextSegmentVisible,
  useTicketRowData,
  useTickets,
  useTriageBadge,
};
