/**
 * Pure filtering, grouping, and empty-state selection helpers for the Super
 * Agent Triage Inbox (`components/triage-inbox.tsx` and
 * `components/triage-inbox-sections.tsx`).
 */

import type { ChangeEvent } from "react";
import { compareByUrgency } from "@/lib/tickets.ts";
import type { InboxState } from "../src/rpc.ts";
import type { TicketView } from "../src/views.ts";

type InboxTab = "needs-you" | "in-flight" | "closed";
type SelectChangeEvent = ChangeEvent<HTMLSelectElement>;
type InputChangeEvent = ChangeEvent<HTMLInputElement>;

const ALL_PROJECTS = "__all__";

function distinctProjects(inbox: InboxState | null): string[] {
  if (inbox === null) {
    return [];
  }
  const names = new Set<string>();
  for (const ticket of [...inbox.open, ...inbox.closed]) {
    names.add(ticket.projectName);
  }
  return [...names].sort((left, right) => left.localeCompare(right));
}

function matchesFilters(ticket: TicketView, project: string, search: string): boolean {
  if (project !== ALL_PROJECTS && ticket.projectName !== project) {
    return false;
  }
  const needle = search.trim().toLowerCase();
  if (needle === "") {
    return true;
  }
  const haystack = [
    ticket.id,
    ticket.displayKey,
    ...ticket.issues,
    ticket.title,
    ticket.projectName,
    ticket.summary,
  ]
    .filter((value): value is string => value !== null)
    .join(" ")
    .toLowerCase();
  return haystack.includes(needle);
}

function selectActiveList(
  tab: InboxTab,
  groups: { needsYou: TicketView[]; inFlight: TicketView[]; closed: TicketView[] },
): TicketView[] {
  if (tab === "needs-you") {
    return groups.needsYou;
  }
  return tab === "in-flight" ? groups.inFlight : groups.closed;
}

function emptyMessageFor(tab: InboxTab, filtered: boolean): string {
  if (filtered) {
    return "No tickets match the current filter.";
  }
  if (tab === "needs-you") {
    return "Nothing needs you right now.";
  }
  return tab === "in-flight" ? "No workers are running or queued." : "No recently closed tickets.";
}

function groupTickets(inbox: InboxState | null) {
  const open = inbox?.open ?? [];
  return {
    needsYou: open.filter((ticket) => ticket.needsPerson).sort(compareByUrgency),
    inFlight: open.filter((ticket) => !ticket.needsPerson),
    closed: inbox?.closed ?? [],
  };
}

export {
  ALL_PROJECTS,
  distinctProjects,
  emptyMessageFor,
  groupTickets,
  type InboxTab,
  type InputChangeEvent,
  matchesFilters,
  type SelectChangeEvent,
  selectActiveList,
};
