/**
 * Canonical ticket formatting shared by injected turn prompts (`prompts.ts`),
 * the ticket tools (`ticket-tools.ts`) and the dispatch result
 * (`dispatch-tool.ts`), so every untrusted field goes through one audited
 * quoting rule with zero drift. The one unquoted value is a worker thread id
 * of bb's own shape, so it stays a link (see `workerThreadRef`).
 */

import {
  acceptHoldText,
  acceptingText,
  closedText,
  THREAD_ID_PATTERN,
  THREAD_MENTION_PREFIX,
  TOOL_DETAIL,
} from "./constants.ts";
import { cardExcerpt, type Ticket, ticketLabel, type UnfinishedIssue } from "./ticket-model.ts";
import { hasCurrentResult, isOpen } from "./ticket-transitions.ts";
import { asData } from "./untrusted.ts";

/** Options controlling how much detail one formatted ticket line carries. */
interface FormatTicketLineOptions {
  /** Prefix line with `- ` for bulleted prompt indices. */
  bullet?: boolean;
  /** Include quoted question, summary preview, and delivery when a current result exists. */
  includePreview: boolean;
  /** Append a `super_agent_ticket_detail` hint when a summary was truncated. */
  includeDetailHint?: boolean;
}

/** Formats linked issue ids as quoted untrusted data for compact ticket lines. */
function issueListPart(issues: readonly string[], key: string): string {
  if (issues.length === 0) {
    return "";
  }
  if (issues.length === 1) {
    return ` | issue: ${asData(issues[0], key)}`;
  }
  return ` | issues: ${issues.map((id) => asData(id, key)).join(", ")}`;
}

/**
 * The worker thread as a bb mention, so the user can open it from the chat.
 * A bb-issued id is not quoted as data, because quoting breaks the link; an
 * id of any other shape is quoted, so stored state cannot inject text.
 * Null while the ticket has no worker.
 */
function workerThreadRef(ticket: Pick<Ticket, "workerThreadId">, key: string): string | null {
  const id = ticket.workerThreadId;
  if (id === null) {
    return null;
  }
  return THREAD_ID_PATTERN.test(id) ? `${THREAD_MENTION_PREFIX}${id}` : asData(id, key);
}

/** Points at the worker thread once one exists; a queued ticket has none yet. */
function threadPart(ticket: Pick<Ticket, "workerThreadId">, key: string): string {
  const ref = workerThreadRef(ticket, key);
  return ref === null ? "" : ` | thread: ${ref}`;
}

/** Formats one ticket as a single bounded line with every external value quoted as data. */
function formatTicketLine(ticket: Ticket, key: string, options: FormatTicketLineOptions): string {
  const prefix = options.bullet ? "- " : "";
  const ended = isOpen(ticket) || ticket.outcome === null ? "" : `: ${ticket.outcome}`;
  const stage = `${ticket.stage}${ended}`;
  const issue = issueListPart(ticket.issues, key);
  const base = `${prefix}${ticketLabel(ticket)} [${stage}] ${asData(ticket.title, key)} (project: ${asData(ticket.projectName, key)})${issue}${threadPart(ticket, key)}`;
  if (!(options.includePreview && hasCurrentResult(ticket))) {
    return base;
  }
  const question = ticket.question === null ? "" : ` | question: ${asData(ticket.question, key)}`;
  const preview = cardExcerpt(ticket.summary);
  const truncated =
    options.includeDetailHint && preview !== null && preview !== ticket.summary?.trim();
  const detailHint = truncated ? ` (call ${TOOL_DETAIL} for full summary)` : "";
  const summary = preview === null ? "" : ` | summary: ${asData(preview, key)}${detailHint}`;
  const delivery = ticket.delivery === null ? "" : ` | delivery: ${asData(ticket.delivery, key)}`;
  return `${base}${question}${summary}${delivery}`;
}

/**
 * What a close request did: it closed the ticket, or it accepted a result
 * whose Linear issues are not finished, which leaves the ticket open
 * while its worker finishes them. Said by the supervisor, never guessed
 * from the ticket's stage afterwards, which may have changed since.
 */
interface CloseResult {
  kind: "closed" | "accepting";
  ticket: Ticket;
}

/** What the orchestrator tool and the CLI say about a close request. */
function closeResultText({ kind, ticket }: CloseResult): string {
  return kind === "closed"
    ? closedText(ticketLabel(ticket))
    : acceptingText(ticketLabel(ticket), ticket.stage);
}

/**
 * The unfinished issues for a worker prompt: validated ids and Linear's
 * fixed state types only, so no text from Linear reaches the worker as
 * the plugin's own words.
 */
function unfinishedForWorker(unfinished: readonly UnfinishedIssue[]): string {
  return unfinished.map(({ issue, state }) => `${issue} (${state.type})`).join(", ");
}

/** Why an accepted ticket is held, for the user, with the team's own state names. */
function acceptHoldReason(unfinished: readonly UnfinishedIssue[]): string {
  return acceptHoldText(
    unfinished.map(({ issue, state }) => `${issue} is ${state.name}`).join(", "),
  );
}

export {
  acceptHoldReason,
  type CloseResult,
  closeResultText,
  formatTicketLine,
  unfinishedForWorker,
  workerThreadRef,
};
