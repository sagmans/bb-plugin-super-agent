/**
 * Canonical single-line ticket formatting shared between injected turn prompts
 * (`prompts.ts`) and `super_agent_tickets` (`ticket-tools.ts`), so every
 * untrusted field goes through one audited quoting rule with zero drift.
 */

import { TOOL_DETAIL } from "./constants.ts";
import { cardExcerpt, type Ticket, ticketLabel } from "./ticket-model.ts";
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

/** Formats one ticket as a single bounded line with every external value quoted as data. */
function formatTicketLine(ticket: Ticket, key: string, options: FormatTicketLineOptions): string {
  const prefix = options.bullet ? "- " : "";
  const ended = isOpen(ticket) || ticket.outcome === null ? "" : `: ${ticket.outcome}`;
  const stage = `${ticket.stage}${ended}`;
  const issue = issueListPart(ticket.issues, key);
  const base = `${prefix}${ticketLabel(ticket)} [${stage}] ${asData(ticket.title, key)} (project: ${asData(ticket.projectName, key)})${issue}`;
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

export { formatTicketLine };
