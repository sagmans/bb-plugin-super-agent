/**
 * Pure filtering, search matching, and status-formatting helpers for the Super
 * Agent workspace sidebar (`components/super-agent-sidebar.tsx` and
 * `components/sidebar-sections.tsx`).
 */

import type { ChangeEvent } from "react";
import type { SessionView } from "../src/views.ts";

type SessionBucket = "active" | "archived";
type InputChangeEvent = ChangeEvent<HTMLInputElement>;

function sessionStatusLabel(session: SessionView): string {
  if (session.needsYouCount > 0) {
    return `${session.needsYouCount} needs you`;
  }
  if (session.workingCount > 0) {
    return `${session.workingCount} working`;
  }
  if (session.openTicketCount > 0) {
    return `${session.openTicketCount} open`;
  }
  return "Idle";
}

function sessionStatusTone(session: SessionView): string {
  return session.needsYouCount > 0 ? "font-medium text-foreground" : "text-muted-foreground";
}

function emptyThreadMessage(bucket: SessionBucket, search: string): string {
  if (search.trim() !== "") {
    return "No matching Super Agent threads.";
  }
  return bucket === "active"
    ? "No active Super Agent threads yet."
    : "No archived Super Agent threads.";
}

function matchesSearch(session: SessionView, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === "") {
    return true;
  }
  const haystack = [session.title, session.threadId, ...session.primaryKeys]
    .join(" ")
    .toLowerCase();
  return haystack.includes(needle);
}

export {
  emptyThreadMessage,
  type InputChangeEvent,
  matchesSearch,
  type SessionBucket,
  sessionStatusLabel,
  sessionStatusTone,
};
