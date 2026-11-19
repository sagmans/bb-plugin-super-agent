/**
 * The ticket vocabulary shared by the store, the tools, the prompts and the
 * UI: stages, report states and the persisted shapes. Each list is
 * defined once here, so adding a stage or a report state updates every
 * user of it, or fails the type check where it is not handled.
 */

import { z } from "zod";
import {
  CARD_SUMMARY_EXCERPT_LENGTH,
  ISSUE_ID_PATTERN,
  NOTICE_EXCERPT_LENGTH,
  NOTICE_KEY_BYTES,
} from "./constants.ts";

/** A stored key must be the hex form the plugin made, never an empty or crafted pattern. */
const NOTICE_KEY_PATTERN = new RegExp(`^[0-9a-f]{${NOTICE_KEY_BYTES * 2}}$`, "u");

/** Where a ticket stands; `working` is the only stage that holds a worker slot. */
const TICKET_STAGES = [
  "queued",
  "working",
  "needs-answer",
  "ready",
  "blocked",
  "failed",
  "done",
] as const;
type TicketStage = (typeof TICKET_STAGES)[number];

/**
 * The stages the UI counts as needing attention, following the
 * dsh-superagent rule that a healthy state takes no space.
 */
const PERSON_STAGES: ReadonlySet<TicketStage> = new Set([
  "needs-answer",
  "ready",
  "blocked",
  "failed",
]);

/**
 * The stages a ticket can be tried again from: its worker stopped without
 * a result, and no answer from the user is what it waits for.
 */
const RETRY_STAGES: ReadonlySet<TicketStage> = new Set(["blocked", "failed"]);

/**
 * Why a closed ticket ended. Every closed ticket can resume on the user's
 * next message to it; the outcome only tells the user and the orchestrator
 * whether the work finished, was not needed, or was stopped by the user.
 */
const TICKET_OUTCOMES = ["completed", "dropped", "stopped"] as const;
type TicketOutcome = (typeof TICKET_OUTCOMES)[number];

/** What a worker may say about its turn; the tool schema and the prompt derive from it. */
const REPORT_STATES = ["ready", "question", "blocked", "failed", "dropped"] as const;
type ReportState = (typeof REPORT_STATES)[number];

/**
 * The stage each report state settles into once the worker's turn ends. A
 * `ready` report with no delivery is the exception: nothing waits for the
 * user, so `recordReport` closes that ticket instead.
 */
const REPORT_STAGE = {
  ready: "ready",
  question: "needs-answer",
  blocked: "blocked",
  failed: "failed",
  dropped: "done",
} as const satisfies Record<ReportState, TicketStage>;

/**
 * Tickets stored before the request was forwarded word for word kept the
 * orchestrator's text under `brief`. It is the closest record of what the
 * user asked, so it becomes the request and no stored ticket is lost.
 */
function migrateTicket(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || "request" in raw || !("brief" in raw)) {
    return raw;
  }
  return { ...raw, request: raw.brief };
}

const ticketFieldsSchema = z.object({
  id: z.string(),
  title: z.string(),
  /** The user's own words. The worker derives every requirement from them. */
  request: z.string(),
  /** Routing facts from the orchestrator; context only, never a requirement. */
  note: z.string().nullable().default(null),
  projectId: z.string(),
  projectName: z.string(),
  createdProject: z.boolean(),
  useWorktree: z.boolean(),
  workerThreadId: z.string().nullable(),
  stage: z.enum(TICKET_STAGES),
  summary: z.string().nullable(),
  question: z.string().nullable(),
  /**
   * Where the user reviews or picks up a `ready` result. Null means the
   * summary is the whole result, so nothing waits for the user.
   */
  delivery: z.string().nullable().default(null),
  /**
   * The tracker issue that a worker keeps for this ticket, such as
   * `ASG-123`; null when no worker named one. A ticket has one issue, so
   * it stays through later turns, a retry and a resume. A stored value
   * that is no identifier is dropped, not refused: it reaches a worker's
   * prompt, and one bad field must not cost the user every ticket.
   */
  issue: z.string().regex(ISSUE_ID_PATTERN).nullable().default(null).catch(null),
  /**
   * Set by the report that will close the ticket, or by the close itself,
   * and cleared whenever work starts again. It has a meaning only while the
   * stage is `done`. A ticket closed by an earlier plugin version has none.
   */
  outcome: z.enum(TICKET_OUTCOMES).nullable().default(null),
  /**
   * The stage a worker's report asked for. It applies when the worker's turn
   * ends, so the ticket keeps its worker slot until the worker really stops.
   * Null means no report in the current turn.
   */
  pendingStage: z.enum(TICKET_STAGES).nullable(),
  /**
   * True while a message the user sent during the running turn may still
   * wait behind it: bb can queue such a message instead of adding it to
   * the turn. No report of that turn may close the ticket then, because
   * the release that follows a close would drop the message together with
   * the worker. Cleared when the turn ends.
   */
  keepOpen: z.boolean().default(false),
  createdAt: z.number(),
  updatedAt: z.number(),
});
const ticketSchema = z.preprocess(migrateTicket, ticketFieldsSchema);
type Ticket = z.infer<typeof ticketFieldsSchema>;

/** What a dispatch supplies; the store owns ids, stages and timestamps. */
type NewTicket = Pick<
  Ticket,
  "title" | "request" | "note" | "projectId" | "projectName" | "createdProject" | "useWorktree"
>;

const stateSchema = z.object({
  version: z.literal(1),
  orchestratorThreadId: z.string().nullable(),
  nextSeq: z.number().int().positive(),
  /** Secret part of the notice tag, made once per install; see untrusted.ts. */
  noticeKey: z.string().regex(NOTICE_KEY_PATTERN),
  tickets: z.array(ticketSchema),
});
type PluginState = z.infer<typeof stateSchema>;

/** Keeps stored summaries bounded, so one chatty worker cannot flood storage. */
function excerpt(text: string, limit: number = NOTICE_EXCERPT_LENGTH): string {
  const trimmed = text.trim();
  return trimmed.length <= limit ? trimmed : `${trimmed.slice(0, limit)}…`;
}

/**
 * Compact card preview for orchestrator lists and notices. Keeping inline
 * summaries short protects the router's context window while the full stored
 * summary stays available via `super_agent_ticket_detail` and the Triage Inbox.
 */
function cardExcerpt(text: string | null): string | null {
  return text === null ? null : excerpt(text, CARD_SUMMARY_EXCERPT_LENGTH);
}

export {
  cardExcerpt,
  excerpt,
  type NewTicket,
  PERSON_STAGES,
  type PluginState,
  REPORT_STAGE,
  REPORT_STATES,
  RETRY_STAGES,
  type ReportState,
  stateSchema,
  TICKET_OUTCOMES,
  TICKET_STAGES,
  type Ticket,
  type TicketOutcome,
  type TicketStage,
};
