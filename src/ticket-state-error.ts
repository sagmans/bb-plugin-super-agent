/**
 * Raised when stored state fails validation. The plugin then refuses to
 * load instead of running on a corrupt record, and the message names the
 * storage key an operator must inspect.
 */
export class TicketStateError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TicketStateError";
  }
}
