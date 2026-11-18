/**
 * The ticket rules: every change to a ticket, written as an I/O-free
 * function on a draft of the state. The store runs each of them inside one
 * serialized write against the latest state, and owns only finding,
 * saving and announcing. Every guard and every `touch` lives here too, so
 * a rule can be read, and a new one written, without knowing how state is
 * stored.
 */

import { MAX_CLOSED_TICKETS_KEPT, NO_FINAL_MESSAGE, TICKET_ID_PREFIX } from "./constants.ts";
import {
  excerpt,
  type NewTicket,
  type PluginState,
  REPORT_STAGE,
  type ReportState,
  type Ticket,
} from "./ticket-model.ts";

/** What a worker says about its turn, as the report tool received it. */
interface Report {
  state: ReportState;
  summary: string;
  question: string | null;
}

/** What a follow-up changed, so a failed send can put exactly that back. */
type FollowUpUndo = Pick<Ticket, "stage" | "question" | "pendingStage"> & {
  /** The ticket's `updatedAt` right after the claim; any later change means "do not undo". */
  claimedAt: number;
};

/** How a follow-up was applied; the supervisor turns each case into an action or a refusal. */
type FollowUp =
  | { kind: "missing" | "closed" | "starting" }
  | { kind: "queued"; ticket: Ticket }
  | { kind: "deliver"; ticket: Ticket; workerThreadId: string; undo: FollowUpUndo };

/** The stage of a closed ticket; nothing changes a ticket after it. */
const CLOSED_STAGE = "done";

const isOpen = (ticket: Ticket) => ticket.stage !== CLOSED_STAGE;

/** One ordering for "recent", so listing and pruning agree on which closed tickets are newest. */
const byUpdatedAt = (left: Ticket, right: Ticket) => left.updatedAt - right.updatedAt;

/**
 * Marks a change. `updatedAt` always moves forward, even within one
 * millisecond, so it also serves as a version for `revertFollowUp`.
 */
function touch(ticket: Ticket): void {
  ticket.updatedAt = Math.max(Date.now(), ticket.updatedAt + 1);
}

/** Adds a queued ticket; its id comes from the same draft, so none is ever reused. */
function addTicket(state: PluginState, fields: NewTicket): Ticket {
  const now = Date.now();
  const ticket: Ticket = {
    ...fields,
    id: `${TICKET_ID_PREFIX}${state.nextSeq}`,
    workerThreadId: null,
    stage: "queued",
    summary: null,
    question: null,
    pendingStage: null,
    createdAt: now,
    updatedAt: now,
  };
  state.nextSeq += 1;
  state.tickets.push(ticket);
  return ticket;
}

/**
 * Takes the oldest queued ticket into a worker slot, if one is free.
 * Counting and claiming in one draft means parallel drains can never launch
 * a ticket twice or pass the limit.
 */
function claimNext(state: PluginState, limit: number): Ticket | undefined {
  const working = state.tickets.filter((ticket) => ticket.stage === "working").length;
  const next = state.tickets.find((ticket) => ticket.stage === "queued");
  if (working >= limit || next === undefined) {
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
 * Links a spawned worker, even to a ticket closed while the spawn ran: the
 * caller then sees the closed stage and releases the worker.
 */
function attachWorker(ticket: Ticket, threadId: string): void {
  ticket.workerThreadId = threadId;
  touch(ticket);
}

/** A worker started a turn: it holds a slot until the turn ends. */
function markWorking(ticket: Ticket): void {
  ticket.stage = "working";
  ticket.pendingStage = null;
  touch(ticket);
}

/** Stores a report; the stage it asks for applies only when the turn ends. */
function recordReport(ticket: Ticket, report: Report): void {
  ticket.summary = report.summary;
  ticket.question = report.state === "question" ? report.question : null;
  ticket.pendingStage = REPORT_STAGE[report.state];
  touch(ticket);
}

/** Only a working ticket settles, so a duplicate or late turn end cannot overwrite a newer stage. */
const isSettling = (ticket: Ticket) => ticket.stage === "working";

/**
 * A worker turn ended on a working ticket: apply its report, or, without
 * one, put the turn's last words in front of the user. Returns whether the
 * worker reported.
 */
function settleTurn(ticket: Ticket, lastAssistantText: string | null): boolean {
  const reported = ticket.pendingStage !== null;
  ticket.stage = ticket.pendingStage ?? "ready";
  ticket.pendingStage = null;
  if (!reported) {
    ticket.summary = excerpt(lastAssistantText ?? NO_FINAL_MESSAGE);
    // A question kept from an earlier report was answered by the follow-up
    // that started this turn.
    ticket.question = null;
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
  ticket.summary = excerpt(summary);
  touch(ticket);
}

/**
 * The worker thread is gone. The ticket drops it, so the next follow-up
 * starts a new worker instead of sending to a thread that no longer
 * exists. This holds even for a ticket that had already failed. Returns
 * whether the ticket failed just now, which is when the user must hear of it.
 */
function loseWorker(ticket: Ticket, summary: string): boolean {
  const newlyFailed = canFail(ticket);
  if (newlyFailed) {
    failTicket(ticket, summary);
  }
  ticket.workerThreadId = null;
  touch(ticket);
  return newlyFailed;
}

function closeTicket(ticket: Ticket): void {
  ticket.stage = CLOSED_STAGE;
  ticket.question = null;
  ticket.pendingStage = null;
  touch(ticket);
}

/**
 * Applies a user follow-up. A ticket without a worker folds it into its
 * brief (and a failed launch is queued again); a ticket with a worker is
 * marked working before the message is sent, so the turn it starts cannot
 * end before the slot is taken. A message that lands mid-turn keeps what
 * the worker already reported in that turn, so the turn end still applies
 * it, unless the report would close the ticket: the user's message says
 * the work is still wanted.
 */
function applyFollowUp(ticket: Ticket | undefined, text: string): FollowUp {
  if (ticket === undefined) {
    return { kind: "missing" };
  }
  if (!isOpen(ticket)) {
    return { kind: "closed" };
  }
  if (ticket.workerThreadId === null && ticket.stage === "working") {
    // The launch already built its prompt; folding text in now would lose it.
    return { kind: "starting" };
  }
  if (ticket.workerThreadId === null) {
    ticket.brief = `${ticket.brief}\n\nFollow-up from the user:\n${text}`;
    ticket.stage = "queued";
    ticket.summary = null;
    touch(ticket);
    return { kind: "queued", ticket: structuredClone(ticket) };
  }
  const before = {
    stage: ticket.stage,
    question: ticket.question,
    pendingStage: ticket.pendingStage,
  };
  if (ticket.stage !== "working" || ticket.pendingStage === CLOSED_STAGE) {
    ticket.question = null;
    ticket.pendingStage = null;
  }
  ticket.stage = "working";
  touch(ticket);
  return {
    kind: "deliver",
    ticket: structuredClone(ticket),
    workerThreadId: ticket.workerThreadId,
    undo: { ...before, claimedAt: ticket.updatedAt },
  };
}

/**
 * Whether a failed send may still be undone: only while the ticket is
 * untouched since the claim. If the worker failed or was deleted meanwhile,
 * that newer stage wins.
 */
const canRevert = (ticket: Ticket, undo: FollowUpUndo) =>
  ticket.stage === "working" && ticket.updatedAt === undo.claimedAt;

/** Puts back what a follow-up changed when its message could not be sent. */
function revertFollowUp(ticket: Ticket, undo: FollowUpUndo): void {
  ticket.stage = undo.stage;
  ticket.question = undo.question;
  ticket.pendingStage = undo.pendingStage;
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
  applyFollowUp,
  attachWorker,
  byUpdatedAt,
  canFail,
  canRevert,
  claimNext,
  closeTicket,
  type FollowUp,
  type FollowUpUndo,
  failTicket,
  isOpen,
  isSettling,
  loseWorker,
  markWorking,
  pruneClosed,
  type Report,
  recordReport,
  requeueUnstarted,
  revertFollowUp,
  settleTurn,
};
