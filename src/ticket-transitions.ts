/**
 * The ticket rules: every change to a ticket, written as an I/O-free
 * function on a draft of the state. The store runs each of them inside one
 * serialized write against the latest state, and owns only finding,
 * saving and announcing. Every guard and every `touch` lives here too, so
 * a rule can be read, and a new one written, without knowing how state is
 * stored.
 */

import {
  MAX_CLOSED_TICKETS_KEPT,
  MAX_RELATED_THREADS_PER_TICKET,
  NO_FINAL_MESSAGE,
  THREAD_ID_PATTERN,
  TICKET_ID_PREFIX,
} from "./constants.ts";
import {
  excerpt,
  mergeIssues,
  type NewTicket,
  normalizeIds,
  normalizeIssues,
  type PluginState,
  REPORT_STAGE,
  type ReportState,
  type Ticket,
  type TicketOutcome,
  type UnfinishedIssue,
} from "./ticket-model.ts";

/** What a worker says about its turn, as the report tool received it. */
interface Report {
  state: ReportState;
  summary: string;
  question: string | null;
  /**
   * Where the user finds a `ready` result; null when the summary is all of
   * it. Kept only for `ready`, as `question` is kept only for `question`:
   * neither has a meaning for another state.
   */
  delivery: string | null;
  /** Tracker issues the worker named in this report; empty when it named none. */
  issues: readonly string[];
  /** Threads outside its own tree the worker started for the ticket; see `Ticket.relatedThreads`. */
  threads: readonly string[];
}

/**
 * The stage of a closed ticket. Only the user's next message to it changes
 * a closed ticket: it resumes the work.
 */
const CLOSED_STAGE = "done";

const isOpen = (ticket: Ticket) => ticket.stage !== CLOSED_STAGE;

/** One ordering for "recent", so listing and pruning agree on which closed tickets are newest. */
const byUpdatedAt = (left: Ticket, right: Ticket) => left.updatedAt - right.updatedAt;

/**
 * Marks a change. `updatedAt` always moves forward, even within one
 * millisecond, so it also serves as a version for `revertClaim`.
 */
function touch(ticket: Ticket): void {
  ticket.updatedAt = Math.max(Date.now(), ticket.updatedAt + 1);
}

/** Adds a queued ticket; its id comes from the same draft, so none is ever reused. */
function addTicket(state: PluginState, fields: NewTicket): Ticket {
  const now = Date.now();
  const issues = normalizeIssues(fields.issues ?? []);
  const ticket: Ticket = {
    title: fields.title,
    request: fields.request,
    note: fields.note,
    projectId: fields.projectId,
    projectName: fields.projectName,
    createdProject: fields.createdProject,
    ownClone: fields.ownClone,
    orchestratorThreadId: fields.orchestratorThreadId,
    id: `${TICKET_ID_PREFIX}${state.nextSeq}`,
    workerThreadId: null,
    stage: "queued",
    summary: null,
    question: null,
    delivery: null,
    issue: issues[0] ?? null,
    issues,
    relatedThreads: [],
    outcome: null,
    pendingStage: null,
    keepOpen: false,
    acceptPending: false,
    acceptHold: null,
    createdAt: now,
    updatedAt: now,
  };
  state.nextSeq += 1;
  state.tickets.push(ticket);
  return ticket;
}

/**
 * Whether one more ticket may be at work. The queue and a retry share this
 * one count, so neither can pass the limit the user set.
 */
const hasFreeSlot = (state: PluginState, limit: number) =>
  state.tickets.filter((ticket) => ticket.stage === "working").length < limit;

/**
 * Takes the oldest queued ticket into a worker slot, if one is free.
 * Counting and claiming in one draft means parallel drains can never launch
 * a ticket twice or pass the limit.
 */
function claimNext(state: PluginState, limit: number): Ticket | undefined {
  const next = state.tickets.find((ticket) => ticket.stage === "queued");
  if (next === undefined || !hasFreeSlot(state, limit)) {
    return;
  }
  next.stage = "working";
  touch(next);
  return next;
}

/** After a restart, a launch that never got its worker goes back to the queue. */
function requeueUnstarted(state: PluginState): void {
  for (const ticket of state.tickets) {
    if (ticket.stage === "working" && ticket.workerThreadId === null) {
      ticket.stage = "queued";
      touch(ticket);
    }
  }
}

/**
 * Whether the ticket is untouched since a caller read it as `seen`, for a
 * caller that waited on bb in between. A launch owns the ticket it claimed
 * only while this holds: after a close, or a close and a message that
 * started a second launch, linking its worker would run a closed ticket or
 * leave the other worker with no owner, and its failure would fail a
 * ticket whose other launch works. A turn end that read bb settles only
 * while this holds, so it never settles over the turn that followed it.
 */
const isUnchangedSince = (ticket: Ticket, seen: Ticket) => ticket.updatedAt === seen.updatedAt;

/** Links a spawned worker; callers match `isUnchangedSince` first. */
function attachWorker(ticket: Ticket, threadId: string): void {
  ticket.workerThreadId = threadId;
  touch(ticket);
}

/** A worker started a turn: it holds a slot until the turn ends. */
function markWorking(ticket: Ticket): void {
  ticket.stage = "working";
  ticket.pendingStage = null;
  ticket.outcome = null;
  touch(ticket);
}

/**
 * How a report closes its ticket, or null when the ticket stays open. A
 * `ready` result with no delivery leaves nothing for the user to review,
 * so the ticket ends by itself, as dsh-superagent ends a ready ticket
 * that has no pull request.
 */
function closingOutcome(report: Report): TicketOutcome | null {
  if (report.state === "dropped") {
    return "dropped";
  }
  return report.state === "ready" && report.delivery === null ? "completed" : null;
}

/** The stage that waits for the user when a report may not close its ticket; see `keepOpen`. */
const KEPT_OPEN_STAGE = "ready";

/**
 * Whether a report must leave its ticket open: a message may still wait
 * behind the turn (see `keepOpen`), or the user accepted and the ticket
 * may close only after its Linear issues are checked (see `acceptPending`).
 */
const mustStayOpen = (ticket: Ticket, report: Report) =>
  ticket.keepOpen || (ticket.acceptPending && report.state === "ready");

/**
 * Adds newly named related threads to the ones a ticket already tracks,
 * oldest first, so a later report never drops an earlier one; the
 * worker's own thread is never its own related thread.
 */
const mergeRelatedThreads = (ticket: Ticket, incoming: readonly string[]): string[] =>
  normalizeIds(
    [...ticket.relatedThreads, ...incoming].filter((id) => id.trim() !== ticket.workerThreadId),
    THREAD_ID_PATTERN,
    MAX_RELATED_THREADS_PER_TICKET,
  );

/**
 * A related thread was archived, or can never be: every closed ticket
 * forgets it, so it is archived at most once and a thread the user
 * brings back stays. Open tickets keep theirs for their own close.
 */
function forgetRelatedThread(state: PluginState, threadId: string): void {
  for (const ticket of state.tickets) {
    if (!isOpen(ticket)) {
      ticket.relatedThreads = ticket.relatedThreads.filter((id) => id !== threadId);
    }
  }
}

/** Stores a report; the stage it asks for applies only when the turn ends. */
function recordReport(ticket: Ticket, report: Report): void {
  const closing = closingOutcome(report);
  const outcome = mustStayOpen(ticket, report) ? null : closing;
  const openStage = closing === null ? REPORT_STAGE[report.state] : KEPT_OPEN_STAGE;
  ticket.summary = report.summary;
  ticket.question = report.state === "question" ? report.question : null;
  ticket.delivery = report.state === "ready" ? report.delivery : null;
  // Reports append newly created or discovered issues without dropping earlier links.
  const mergedIssues = mergeIssues(ticket.issues, report.issues);
  ticket.issues = mergedIssues;
  ticket.issue = mergedIssues[0] ?? null;
  ticket.relatedThreads = mergeRelatedThreads(ticket, report.threads);
  ticket.outcome = outcome;
  // The outcome decides: every report that closes its ticket has one, so
  // `REPORT_STAGE` applies only to a report that never closes.
  ticket.pendingStage = outcome === null ? openStage : CLOSED_STAGE;
  touch(ticket);
}

/**
 * Whether the summary and delivery describe the ticket's latest result.
 * While a worker runs, or the ticket waits for one, they are left from an
 * earlier turn and would mislead whoever reads them.
 */
const hasCurrentResult = (ticket: Ticket) =>
  ticket.stage !== "working" && ticket.stage !== "queued";

/** Only a working ticket settles, so a duplicate or late turn end cannot overwrite a newer stage. */
const isSettling = (ticket: Ticket) => ticket.stage === "working";

/**
 * A turn end now would settle with no report (see `settleTurn`), which is
 * when a worker may only be waiting for threads it started.
 */
const endsUnreported = (ticket: Ticket) => isSettling(ticket) && ticket.pendingStage === null;

/**
 * A worker turn ended on a working ticket: apply its report, or, without
 * one, put the turn's last words in front of the user. Returns whether the
 * worker reported.
 */
function settleTurn(ticket: Ticket, lastAssistantText: string | null): boolean {
  const reported = ticket.pendingStage !== null;
  ticket.stage = ticket.pendingStage ?? "ready";
  ticket.pendingStage = null;
  ticket.keepOpen = false;
  if (!reported) {
    ticket.summary = excerpt(lastAssistantText ?? NO_FINAL_MESSAGE);
    // A question kept from an earlier report was answered by the follow-up
    // that started this turn, and an earlier delivery may no longer hold.
    ticket.question = null;
    ticket.delivery = null;
  }
  touch(ticket);
  return reported;
}

/**
 * Only a ticket not yet failed may fail, so one failure seen by both a
 * live event and a status lookup is announced once.
 */
const canFail = (ticket: Ticket) => ticket.stage !== "failed";

/** The one failure rule for launches and failed turns; callers match `canFail` first. */
function failTicket(ticket: Ticket, summary: string): void {
  ticket.stage = "failed";
  ticket.pendingStage = null;
  ticket.keepOpen = false;
  ticket.outcome = null;
  // A result delivered by an earlier turn is not the result of this failure,
  // and a hold on that result no longer says what the user can do.
  ticket.delivery = null;
  ticket.acceptHold = null;
  ticket.summary = excerpt(summary);
  touch(ticket);
}

/** The cause of a failure, found after the ticket failed; callers match the ticket as it failed first. */
function nameFailure(ticket: Ticket, summary: string): void {
  ticket.summary = excerpt(summary);
  touch(ticket);
}

/**
 * The worker thread is gone. The ticket drops it, so the next follow-up
 * starts a new worker instead of sending to a thread that no longer
 * exists. This holds even for a ticket that had already failed, and for a
 * closed one, which only forgets the worker: it has nothing to fail.
 * Returns whether the ticket failed just now, which is when the user must
 * hear of it.
 */
function loseWorker(ticket: Ticket, summary: string): boolean {
  const newlyFailed = isOpen(ticket) && canFail(ticket);
  if (newlyFailed) {
    failTicket(ticket, summary);
  }
  ticket.workerThreadId = null;
  touch(ticket);
  return newlyFailed;
}

/**
 * The user closes a ticket. Closing a result that waited for review
 * accepts it; closing anything else stops work the user no longer wants.
 */
function closeTicket(ticket: Ticket): void {
  ticket.outcome = ticket.stage === "ready" ? "completed" : "stopped";
  ticket.stage = CLOSED_STAGE;
  ticket.question = null;
  ticket.pendingStage = null;
  ticket.keepOpen = false;
  ticket.acceptPending = false;
  ticket.acceptHold = null;
  touch(ticket);
}

/**
 * The worker of an accepted ticket came back `ready`, but a Linear issue
 * is still not finished. The ticket waits for the user again with the
 * reason in view; `acceptPending` stays, so the next Accept asks again.
 */
function holdAccept(ticket: Ticket, unfinished: readonly UnfinishedIssue[]): void {
  ticket.acceptHold = [...unfinished];
  touch(ticket);
}

/** Keeps storage bounded: only the newest closed tickets survive. */
function pruneClosed(state: PluginState): void {
  const closed = state.tickets.filter((ticket) => !isOpen(ticket));
  const excess = closed.length - MAX_CLOSED_TICKETS_KEPT;
  if (excess <= 0) {
    return;
  }
  const drop = new Set(
    closed
      .sort(byUpdatedAt)
      .slice(0, excess)
      .map((ticket) => ticket.id),
  );
  state.tickets = state.tickets.filter((ticket) => !drop.has(ticket.id));
}

export {
  addTicket,
  attachWorker,
  byUpdatedAt,
  CLOSED_STAGE,
  canFail,
  claimNext,
  closeTicket,
  endsUnreported,
  failTicket,
  forgetRelatedThread,
  hasCurrentResult,
  hasFreeSlot,
  holdAccept,
  isOpen,
  isSettling,
  isUnchangedSince,
  loseWorker,
  markWorking,
  nameFailure,
  pruneClosed,
  type Report,
  recordReport,
  requeueUnstarted,
  settleTurn,
  touch,
};
