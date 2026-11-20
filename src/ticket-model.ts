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
  LINEAR_STATE_NAME_MAX_LENGTH,
  LINEAR_STATE_TYPE_MAX_LENGTH,
  MAX_ISSUES_PER_TICKET,
  NOTICE_EXCERPT_LENGTH,
  NOTICE_KEY_BYTES,
  ORCHESTRATOR_TITLE,
} from "./constants.ts";
import { sessionSchema } from "./session-model.ts";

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
 * Keeps only well-formed Linear identifiers, deduplicated in order and capped
 * so storage, worker prompts, and UI chips stay bounded.
 */
function normalizeIssues(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (ISSUE_ID_PATTERN.test(trimmed) && !seen.has(trimmed)) {
      seen.add(trimmed);
      clean.push(trimmed);
      if (clean.length >= MAX_ISSUES_PER_TICKET) {
        break;
      }
    }
  }
  return clean;
}

/** Appends newly discovered issue ids onto existing ones without dropping earlier links. */
function mergeIssues(existing: readonly string[], incoming: readonly string[]): string[] {
  return normalizeIssues([...existing, ...incoming]);
}

/**
 * Primary identifier shown across threads, notices, CLI, and UI: the first
 * linked Linear issue (with `+N` when multiple exist), falling back to the
 * internal `T-n` id only when unlinked.
 */
function ticketDisplayKey(ticket: Pick<Ticket, "id" | "issues">): string {
  const [primary] = ticket.issues;
  if (primary === undefined) {
    return ticket.id;
  }
  if (ticket.issues.length === 1) {
    return primary;
  }
  return `${primary} +${ticket.issues.length - 1}`;
}

/** Human-facing ticket label that keeps the internal `T-n` visible beside linked Linear ids. */
function ticketLabel(ticket: Pick<Ticket, "id" | "issues">): string {
  return ticket.issues.length === 0 ? ticket.id : `${ticketDisplayKey(ticket)} (${ticket.id})`;
}

/** Title of a worker thread in bb's thread list: Linear-primary when linked, `T-n` otherwise. */
function workerThreadTitle(ticket: Pick<Ticket, "id" | "issues" | "title">): string {
  return `${ticketDisplayKey(ticket)}: ${ticket.title}`;
}

/** Extracts valid string issue identifiers from stored legacy `issue` and `issues` fields. */
function collectStoredIssues(record: Record<string, unknown>): string[] {
  const rawList = Array.isArray(record.issues)
    ? record.issues.filter((item): item is string => typeof item === "string")
    : [];
  const rawSingle = typeof record.issue === "string" ? [record.issue] : [];
  return normalizeIssues([...rawList, ...rawSingle]);
}

/**
 * Migrates older stored tickets without losing data: copies legacy `brief`
 * into `request`, promotes singular `issue` into `issues[]`, and drops any
 * malformed stored identifier so one bad field never costs the user every ticket.
 */
function migrateTicket(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) {
    return raw;
  }
  const record = raw as Record<string, unknown>;
  const issues = collectStoredIssues(record);
  const migrated: Record<string, unknown> = {
    ...record,
    issues,
    issue: issues[0] ?? null,
  };
  if (!("request" in record) && "brief" in record) {
    migrated.request = record.brief;
  }
  return migrated;
}

/**
 * Where one Linear issue stands. `type` is Linear's fixed state category
 * (`started`, `completed`, ...); `name` is the team's own column name,
 * untrusted text kept only for the user to read.
 */
const linearIssueStateSchema = z.object({
  name: z.string().max(LINEAR_STATE_NAME_MAX_LENGTH),
  type: z.string().max(LINEAR_STATE_TYPE_MAX_LENGTH),
});
type LinearIssueState = z.infer<typeof linearIssueStateSchema>;

/** A linked Linear issue that keeps an accepted ticket open, as it was read. */
const unfinishedIssueSchema = z.object({
  issue: z.string().regex(ISSUE_ID_PATTERN),
  state: linearIssueStateSchema,
});
type UnfinishedIssue = z.infer<typeof unfinishedIssueSchema>;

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
  /** Originating Super Agent thread that dispatched this ticket, or null for pre-upgrade tickets. */
  orchestratorThreadId: z.string().nullable().default(null),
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
   * Primary Linear issue identifier (`issues[0] ?? null`), kept in sync for
   * backwards compatibility with stored state and single-issue consumers.
   */
  issue: z.string().regex(ISSUE_ID_PATTERN).nullable().default(null).catch(null),
  /**
   * Ordered Linear issue identifiers linked to this ticket (first is primary).
   * Persisted across turns, retries, and resumes; sanitized during load so a
   * malformed stored entry cannot break loading the rest of the ticket store.
   */
  issues: z.array(z.string().regex(ISSUE_ID_PATTERN)).max(MAX_ISSUES_PER_TICKET).default([]),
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
  /**
   * True from the user's Accept of a ticket whose Linear issues were not
   * finished until the ticket closes. While it holds, a `ready` result
   * closes the ticket only after its issues are checked again; a new
   * message from the user clears it, because their words start new work.
   */
  acceptPending: z.boolean().default(false),
  /**
   * Why an accepted ticket is still open: the issues that were not
   * finished when its worker came back `ready`. Stored as data, so the
   * words shown to the user can change without touching stored tickets;
   * null when nothing holds the ticket.
   */
  acceptHold: z
    .array(unfinishedIssueSchema)
    .max(MAX_ISSUES_PER_TICKET)
    .nullable()
    .default(null)
    .catch(null),
  createdAt: z.number(),
  updatedAt: z.number(),
});
const ticketSchema = z.preprocess(migrateTicket, ticketFieldsSchema);
type Ticket = z.infer<typeof ticketFieldsSchema>;

/** What a dispatch supplies; the store owns ids, stages and timestamps. */
type NewTicket = Pick<
  Ticket,
  | "title"
  | "request"
  | "note"
  | "projectId"
  | "projectName"
  | "createdProject"
  | "useWorktree"
  | "orchestratorThreadId"
> & {
  /** Optional Linear issues attached or created before launching the worker. */
  issues?: readonly string[];
};

/**
 * Backfills `orchestratorThreadId` onto pre-upgrade tickets during legacy
 * migration so they belong to the migrated legacy session across prompts,
 * sidebar counters, and notice routing instead of leaking into newer sessions.
 */
function backfillLegacyTickets(rawTickets: unknown, legacyId: string): unknown {
  if (!Array.isArray(rawTickets)) {
    return rawTickets;
  }
  return rawTickets.map((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) {
      return entry;
    }
    const ticket = entry as Record<string, unknown>;
    if (typeof ticket.orchestratorThreadId === "string" && ticket.orchestratorThreadId.length > 0) {
      return ticket;
    }
    return { ...ticket, orchestratorThreadId: legacyId };
  });
}

/**
 * Migrates single-orchestrator state into the multi-session list on load so
 * existing installs keep their chat history and route legacy tickets cleanly.
 */
function migrateState(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) {
    return raw;
  }
  const record = raw as Record<string, unknown>;
  if ("sessions" in record && record.sessions !== undefined) {
    return record;
  }
  const legacyId =
    typeof record.orchestratorThreadId === "string" && record.orchestratorThreadId.length > 0
      ? record.orchestratorThreadId
      : null;
  if (legacyId === null) {
    return { ...record, sessions: [] };
  }
  const now = Date.now();
  return {
    ...record,
    tickets: backfillLegacyTickets(record.tickets, legacyId),
    sessions: [
      {
        threadId: legacyId,
        title: ORCHESTRATOR_TITLE,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        legacy: true,
      },
    ],
  };
}

const stateFieldsSchema = z.object({
  version: z.literal(1),
  orchestratorThreadId: z.string().nullable(),
  sessions: z.array(sessionSchema).default([]),
  nextSeq: z.number().int().positive(),
  /** Secret part of the notice tag, made once per install; see untrusted.ts. */
  noticeKey: z.string().regex(NOTICE_KEY_PATTERN),
  tickets: z.array(ticketSchema),
});
const stateSchema = z.preprocess(migrateState, stateFieldsSchema);
type PluginState = z.infer<typeof stateFieldsSchema>;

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
  type LinearIssueState,
  mergeIssues,
  type NewTicket,
  normalizeIssues,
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
  ticketDisplayKey,
  ticketLabel,
  type UnfinishedIssue,
  workerThreadTitle,
};
