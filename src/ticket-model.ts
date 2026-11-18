/**
 * The ticket vocabulary shared by the store, the tools, the prompts and the
 * page: stages, report states and the persisted shapes. Each list is
 * defined once here, so adding a stage or a report state updates every
 * user of it, or fails the type check where it is not handled.
 */

import { z } from "zod";
import { NOTICE_EXCERPT_LENGTH, NOTICE_KEY_BYTES } from "./constants.ts";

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
 * The stages the page counts as needing attention, following the
 * dsh-superagent rule that a healthy state takes no space.
 */
const PERSON_STAGES: ReadonlySet<TicketStage> = new Set([
  "needs-answer",
  "ready",
  "blocked",
  "failed",
]);

/** What a worker may say about its turn; the tool schema and the prompt derive from it. */
const REPORT_STATES = ["ready", "question", "blocked", "failed", "dropped"] as const;
type ReportState = (typeof REPORT_STATES)[number];

/** The stage each report state settles into once the worker's turn ends. */
const REPORT_STAGE = {
  ready: "ready",
  question: "needs-answer",
  blocked: "blocked",
  failed: "failed",
  dropped: "done",
} as const satisfies Record<ReportState, TicketStage>;

const ticketSchema = z.object({
  id: z.string(),
  title: z.string(),
  brief: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  createdProject: z.boolean(),
  useWorktree: z.boolean(),
  workerThreadId: z.string().nullable(),
  stage: z.enum(TICKET_STAGES),
  summary: z.string().nullable(),
  question: z.string().nullable(),
  /**
   * The stage a worker's report asked for. It applies when the worker's turn
   * ends, so the ticket keeps its worker slot until the worker really stops.
   * Null means no report in the current turn.
   */
  pendingStage: z.enum(TICKET_STAGES).nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
type Ticket = z.infer<typeof ticketSchema>;

/** What a dispatch supplies; the store owns ids, stages and timestamps. */
type NewTicket = Pick<
  Ticket,
  "title" | "brief" | "projectId" | "projectName" | "createdProject" | "useWorktree"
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

/** Keeps stored summaries short, so one chatty worker cannot flood the orchestrator. */
function excerpt(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= NOTICE_EXCERPT_LENGTH
    ? trimmed
    : `${trimmed.slice(0, NOTICE_EXCERPT_LENGTH)}…`;
}

export {
  excerpt,
  type NewTicket,
  PERSON_STAGES,
  type PluginState,
  REPORT_STAGE,
  REPORT_STATES,
  type ReportState,
  stateSchema,
  TICKET_STAGES,
  type Ticket,
  type TicketStage,
};
