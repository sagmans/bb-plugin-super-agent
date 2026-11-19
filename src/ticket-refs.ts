/**
 * Resolves user- and agent-supplied ticket references (`T-12` or `ASG-123`)
 * against stored tickets. Open tickets take priority for Linear identifiers,
 * and ambiguous matches fail closed so actions never target the wrong worker.
 */

import { ISSUE_ID_PATTERN, TICKET_ID_PATTERN } from "./constants.ts";
import { SupervisorError } from "./supervisor-error.ts";
import type { Ticket } from "./ticket-model.ts";
import { byUpdatedAt, isOpen } from "./ticket-transitions.ts";
import type { TicketStore } from "./tickets.ts";

/** Outcome of resolving a `T-n` or Linear issue reference against stored tickets. */
type TicketRefResolution =
  | { kind: "found"; ticket: Ticket }
  | { kind: "missing" }
  | { kind: "ambiguous"; matches: readonly Ticket[] };

/** Resolves either an internal ticket id (`T-12`) or a linked Linear issue id (`ASG-123`). */
function resolveTicketRef(store: TicketStore, ref: string): TicketRefResolution {
  const trimmed = ref.trim();
  if (TICKET_ID_PATTERN.test(trimmed)) {
    const match = store.ticket(trimmed);
    return match === undefined ? { kind: "missing" } : { kind: "found", ticket: match };
  }
  if (!ISSUE_ID_PATTERN.test(trimmed)) {
    return { kind: "missing" };
  }
  const openMatches = store.openTickets().filter((ticket) => ticket.issues.includes(trimmed));
  if (openMatches.length === 1) {
    return { kind: "found", ticket: openMatches[0] };
  }
  if (openMatches.length > 1) {
    return { kind: "ambiguous", matches: openMatches };
  }
  const closedMatches = store
    .allTickets()
    .filter((ticket) => !isOpen(ticket) && ticket.issues.includes(trimmed))
    .sort(byUpdatedAt);
  const newestClosed = closedMatches.at(-1);
  return newestClosed === undefined ? { kind: "missing" } : { kind: "found", ticket: newestClosed };
}

/** Resolves a reference into one ticket or throws a clear refusal for missing/ambiguous ids. */
function requireTicket(store: TicketStore, ref: string): Ticket {
  const resolved = resolveTicketRef(store, ref);
  if (resolved.kind === "found") {
    return resolved.ticket;
  }
  if (resolved.kind === "ambiguous") {
    const ids = resolved.matches.map((ticket) => ticket.id).join(", ");
    throw new SupervisorError(
      `Multiple open tickets track ${ref} (${ids}). Name the internal ticket id instead.`,
    );
  }
  throw new SupervisorError(`No ticket ${ref}.`);
}

export { requireTicket, resolveTicketRef, type TicketRefResolution };
