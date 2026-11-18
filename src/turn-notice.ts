/**
 * What the user hears when a worker's turn has settled. Kept apart from
 * the ticket rules: those say how a ticket changes, these say how much of
 * the user's attention the change may take.
 */

import { NOTE_COMPLETED, NOTE_NO_REPORT } from "./constants.ts";
import type { Ticket } from "./ticket-model.ts";

/**
 * Whether a settled turn ends without a notice. A dropped ticket has
 * nothing the user can use, so it must not take their attention.
 */
const endsQuietly = (ticket: Ticket) => ticket.outcome === "dropped";

/**
 * Why a settled turn changed the stage, for its notice; null when the
 * stage says it all. Callers match `endsQuietly` first.
 */
function settledNote(ticket: Ticket, reported: boolean): string | null {
  if (!reported) {
    return NOTE_NO_REPORT;
  }
  return ticket.outcome === "completed" ? NOTE_COMPLETED : null;
}

export { endsQuietly, settledNote };
