/**
 * Read-model projections shared by the RPC layer (`rpc.ts`), UI (`app.tsx`),
 * and operator CLI (`cli.ts`). Keeping schemas and projection functions here
 * breaks `cli.ts -> rpc.ts` coupling and computes session summaries in a single
 * O(S + T) pass over stored tickets.
 */

import { z } from "zod";
import { INBOX_MAX_CLOSED_SHOWN, MAX_SESSION_PRIMARY_KEYS } from "./constants.ts";
import type { SuperAgentSession } from "./session-model.ts";
import { canRetry } from "./ticket-claims.ts";
import { acceptHoldReason } from "./ticket-format.ts";
import {
  PERSON_STAGES,
  TICKET_OUTCOMES,
  TICKET_STAGES,
  type Ticket,
  ticketDisplayKey,
} from "./ticket-model.ts";
import { isOpen } from "./ticket-transitions.ts";
import type { TicketStore } from "./tickets.ts";

/** What the UI and CLI need per ticket; the full request stays server-side to keep list payloads small. */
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
  /** Why an accepted ticket is still open, in words for the user; see `Ticket.acceptHold`. */
  acceptHold: z.string().nullable(),
  issue: z.string().nullable(),
  issues: z.array(z.string()),
  orchestratorThreadId: z.string().nullable(),
  workerThreadId: z.string().nullable(),
  updatedAt: z.number(),
});
type TicketView = z.infer<typeof ticketViewSchema>;

/** Summary of one hidden Super Agent thread shown in the Super Agent sidebar and CLI. */
const sessionViewSchema = z.object({
  threadId: z.string(),
  title: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  archivedAt: z.number().nullable(),
  legacy: z.boolean(),
  ticketCount: z.number(),
  openTicketCount: z.number(),
  needsYouCount: z.number(),
  workingCount: z.number(),
  primaryKeys: z.array(z.string()),
});
type SessionView = z.infer<typeof sessionViewSchema>;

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
    acceptHold: ticket.acceptHold === null ? null : acceptHoldReason(ticket.acceptHold),
    issue: ticket.issue,
    issues: [...ticket.issues],
    orchestratorThreadId: ticket.orchestratorThreadId,
    workerThreadId: ticket.workerThreadId,
    updatedAt: ticket.updatedAt,
  };
}

/** Collects up to `MAX_SESSION_PRIMARY_KEYS` distinct display keys, open and newest first. */
function collectPrimaryKeys(openTickets: Ticket[], closedTickets: Ticket[]): string[] {
  const byNewest = (left: Ticket, right: Ticket) => right.updatedAt - left.updatedAt;
  const primaryKeys: string[] = [];
  const seen = new Set<string>();
  for (const ticket of [...openTickets.sort(byNewest), ...closedTickets.sort(byNewest)]) {
    const key = ticketDisplayKey(ticket);
    if (!seen.has(key)) {
      seen.add(key);
      primaryKeys.push(key);
      if (primaryKeys.length >= MAX_SESSION_PRIMARY_KEYS) {
        break;
      }
    }
  }
  return primaryKeys;
}

/** Projects one session from its pre-grouped tickets in a single pass, open and newest first. */
function projectSession(session: SuperAgentSession, linked: readonly Ticket[]): SessionView {
  let openTicketCount = 0;
  let needsYouCount = 0;
  let workingCount = 0;
  const openTickets: Ticket[] = [];
  const closedTickets: Ticket[] = [];
  for (const ticket of linked) {
    if (isOpen(ticket)) {
      openTicketCount += 1;
      needsYouCount += PERSON_STAGES.has(ticket.stage) ? 1 : 0;
      workingCount += ticket.stage === "working" ? 1 : 0;
      openTickets.push(ticket);
    } else {
      closedTickets.push(ticket);
    }
  }
  return {
    threadId: session.threadId,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    archivedAt: session.archivedAt,
    legacy: session.legacy,
    ticketCount: linked.length,
    openTicketCount,
    needsYouCount,
    workingCount,
    primaryKeys: collectPrimaryKeys(openTickets, closedTickets),
  };
}

/** All stored Super Agent sessions projected in O(S + T), newest activity first. */
function sessionViews(store: TicketStore): SessionView[] {
  const bySession = new Map<string, Ticket[]>();
  for (const ticket of store.allTickets()) {
    if (ticket.orchestratorThreadId !== null) {
      const list = bySession.get(ticket.orchestratorThreadId);
      if (list === undefined) {
        bySession.set(ticket.orchestratorThreadId, [ticket]);
      } else {
        list.push(ticket);
      }
    }
  }
  return store
    .sessions()
    .map((session) => projectSession(session, bySession.get(session.threadId) ?? []));
}

/** Open tickets projected for the UI and CLI. */
function openTicketViews(store: TicketStore): TicketView[] {
  return store.openTickets().map(ticketViewOf);
}

/** Recent closed tickets, newest first, for the Triage Inbox history view. */
function recentClosedViews(store: TicketStore): TicketView[] {
  return store.recentlyClosed(INBOX_MAX_CLOSED_SHOWN).slice().reverse().map(ticketViewOf);
}

export {
  openTicketViews,
  recentClosedViews,
  type SessionView,
  sessionViewSchema,
  sessionViews,
  type TicketView,
  ticketViewOf,
  ticketViewSchema,
};
