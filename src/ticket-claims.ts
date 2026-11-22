/**
 * The ticket rules for what the user asks of an existing ticket: a
 * follow-up message, or another try. Both are a claim: the ticket is
 * marked before bb is asked to act. They are apart from
 * ticket-transitions.ts because they are the only rules that can be
 * undone: a failed send puts back exactly what the claim changed.
 */

import { ACCEPT_NOTE_LABEL, FOLLOW_UP_LABEL } from "./constants.ts";
import { type PluginState, RETRY_STAGES, type Ticket, type TicketStage } from "./ticket-model.ts";
import { CLOSED_STAGE, hasFreeSlot, touch } from "./ticket-transitions.ts";

/** What a claim changed, so a failed send can put exactly that back. */
type ClaimUndo = Pick<
  Ticket,
  "stage" | "question" | "pendingStage" | "outcome" | "keepOpen" | "acceptPending" | "acceptHold"
> & {
  /** The ticket's `updatedAt` right after the claim; any later change means "do not undo". */
  claimedAt: number;
};

/** How a claim was applied; the caller turns each case into an action or a refusal. */
type Claim =
  | { kind: "missing" | "starting" }
  | { kind: "queued"; ticket: Ticket }
  | {
      kind: "deliver";
      ticket: Ticket;
      workerThreadId: string;
      undo: ClaimUndo;
    };

/**
 * How a retry was applied: as a claim, refused because of the ticket's
 * stage, or `busy` because its worker would run past the worker limit.
 */
type Retry = Claim | Refused | { kind: "busy" };

/** How an Accept was applied: as a claim, or refused because the ticket is no longer `ready`. */
type Accept = Claim | Refused;

/** A claim refused because of the ticket's stage, which the caller names to the user. */
interface Refused {
  kind: "refused";
  stage: TicketStage;
}

/**
 * What a claim does to the request of a ticket that has no worker. Its
 * next worker starts from that request alone, so words that must reach it
 * have to be in there.
 */
type Fold = (ticket: Ticket) => void;

/**
 * How a claim changes the user's acceptance: an Accept sets it, a
 * follow-up clears it (the user's new words start new work), and a retry
 * keeps it (it carries no new words).
 */
type Acceptance = "set" | "clear" | "keep";

function applyAcceptance(ticket: Ticket, acceptance: Acceptance): void {
  if (acceptance !== "keep") {
    ticket.acceptPending = acceptance === "set";
  }
  // Every claim starts a turn, and a hold explains only the turn before.
  ticket.acceptHold = null;
}

/**
 * Claims a ticket for work the user asked for. A ticket without a worker
 * is queued again, after `fold` changed its request; a ticket with a
 * worker is marked working before the message is sent, so the turn it
 * starts cannot end before the slot is taken. A message that lands
 * mid-turn keeps what the worker already reported in that turn, so the
 * turn end still applies it, unless the report would close the ticket:
 * the user's message says the work is still wanted. A report that comes after the message cannot
 * close the ticket either; see `keepOpen`. For the same reason a closed
 * ticket resumes: only the user writes here, so their message lifts their
 * own stop.
 */
function claimTicket(
  ticket: Ticket | undefined,
  fold: Fold,
  acceptance: Acceptance,
  turnRuns: boolean,
): Claim {
  if (ticket === undefined) {
    return { kind: "missing" };
  }
  if (ticket.workerThreadId === null && ticket.stage === "working") {
    // The launch already built its prompt; folding text in now would lose it.
    return { kind: "starting" };
  }
  if (ticket.workerThreadId === null) {
    fold(ticket);
    applyAcceptance(ticket, acceptance);
    ticket.stage = "queued";
    ticket.summary = null;
    ticket.delivery = null;
    ticket.outcome = null;
    touch(ticket);
    return { kind: "queued", ticket: structuredClone(ticket) };
  }
  const before = {
    stage: ticket.stage,
    question: ticket.question,
    pendingStage: ticket.pendingStage,
    outcome: ticket.outcome,
    keepOpen: ticket.keepOpen,
    acceptPending: ticket.acceptPending,
    acceptHold: ticket.acceptHold,
  };
  applyAcceptance(ticket, acceptance);
  if (ticket.stage !== "working" || ticket.pendingStage === CLOSED_STAGE) {
    ticket.question = null;
    ticket.pendingStage = null;
    ticket.outcome = null;
  }
  // Only a message that lands in a running turn can wait behind it; one
  // that starts the turn is read before the worker reports. A working
  // ticket whose worker waits for its threads runs no turn.
  ticket.keepOpen = ticket.stage === "working" && turnRuns;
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
 * Puts words for the worker into the request of a ticket that has no
 * worker, under a label that says who wrote them: the next worker reads
 * the request alone, and must not take the plugin's words for the user's.
 */
const foldWords =
  (label: string, text: string): Fold =>
  (waiting) => {
    waiting.request = `${waiting.request}\n\n${label}\n${text}`;
  };

/**
 * A user follow-up. A ticket without a worker gets the user's words in
 * its request, marked as theirs; a worker gets them as a message, which
 * the caller sends. `turnRuns` is false while the worker waits for
 * threads it started (see `WaitingWorkers`): its ticket is working, but
 * the message starts a turn rather than landing in one.
 */
function applyFollowUp(ticket: Ticket | undefined, text: string, turnRuns: boolean): Claim {
  return claimTicket(ticket, foldWords(FOLLOW_UP_LABEL, text), "clear", turnRuns);
}

/**
 * The user accepted a `ready` result whose Linear issues are not
 * finished: the worker is asked to finish them, and the ticket is marked
 * so that its next `ready` result closes it. Only a `ready` ticket can be
 * accepted; any other stage means the ticket changed after the user
 * clicked, so the claim is refused and nothing changes.
 */
function applyAccept(ticket: Ticket | undefined, text: string): Accept {
  if (ticket !== undefined && ticket.stage !== "ready") {
    return { kind: "refused", stage: ticket.stage };
  }
  // A ready ticket runs no turn.
  return claimTicket(ticket, foldWords(ACCEPT_NOTE_LABEL, text), "set", false);
}

/** A retry adds no words: the request stays as the user wrote it. */
const keepRequest: Fold = () => undefined;

/**
 * Whether a ticket can be tried again: only one in `RETRY_STAGES`. Any
 * other stage has a running worker, a result, or a question.
 * `WorkerControl` asks this before it looks up the worker, so a refused
 * retry touches nothing; `applyRetry` is still what decides.
 */
const canRetry = (ticket: Ticket) => RETRY_STAGES.has(ticket.stage);

/**
 * The user asks to try a ticket again; see `canRetry` for the rule. A
 * follow-up may pass the worker limit, because holding it back would hold
 * back the user's own words. A retry carries none, and after an outage
 * the user retries many tickets at once, so it takes a slot only when one
 * is free. A ticket with no worker needs no check: it waits in the queue,
 * where `claimNext` holds the limit.
 */
function applyRetry(state: PluginState, id: string, limit: number): Retry {
  const ticket = state.tickets.find((candidate) => candidate.id === id);
  if (ticket !== undefined && !canRetry(ticket)) {
    return { kind: "refused", stage: ticket.stage };
  }
  if (ticket !== undefined && ticket.workerThreadId !== null && !hasFreeSlot(state, limit)) {
    return { kind: "busy" };
  }
  // A failed or blocked ticket runs no turn.
  return claimTicket(ticket, keepRequest, "keep", false);
}

/**
 * Whether a failed send may still be undone: only while the ticket is
 * untouched since the claim. If the worker failed or was deleted meanwhile,
 * that newer stage wins.
 */
const canRevert = (ticket: Ticket, undo: ClaimUndo) =>
  ticket.stage === "working" && ticket.updatedAt === undo.claimedAt;

/** Puts back what a claim changed when its worker could not be set to work. */
function revertClaim(ticket: Ticket, undo: ClaimUndo): void {
  ticket.stage = undo.stage;
  ticket.question = undo.question;
  ticket.pendingStage = undo.pendingStage;
  ticket.outcome = undo.outcome;
  ticket.keepOpen = undo.keepOpen;
  ticket.acceptPending = undo.acceptPending;
  ticket.acceptHold = undo.acceptHold;
  touch(ticket);
}

export {
  type Accept,
  applyAccept,
  applyFollowUp,
  applyRetry,
  type Claim,
  type ClaimUndo,
  canRetry,
  canRevert,
  type Retry,
  revertClaim,
};
