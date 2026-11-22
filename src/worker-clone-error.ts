import { SupervisorError } from "./supervisor-error.ts";

/**
 * A ticket's clone could not be made or used. It is a kind of
 * SupervisorError, so the failed ticket shows its message to the user.
 */
export class WorkerCloneError extends SupervisorError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WorkerCloneError";
  }
}
