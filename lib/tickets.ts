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
import type { rpcContract } from "../src/rpc.ts";
import type { SessionView, TicketView } from "../src/views.ts";
import { parseSuperAgentRoute } from "./session-routes.ts";
import { currentInbox, type InboxSnapshot, requestInbox, subscribeInbox } from "./ticket-store.ts";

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
  closeLabel,
  compareByUrgency,
  formatRelativeTime,
  isHttpUrl,
  NOTICE_MODE_LABEL,
  OUTCOME_LABEL,
  retryLabel,
  STAGE_LABEL,
  stopLabel,
  useInbox,
  useSessions,
  useSuperAgentPageTitle,
  useTicketContextSegmentVisible,
  useTicketRowData,
  useTickets,
  useTriageBadge,
};
