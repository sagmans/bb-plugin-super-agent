/**
 * The error a tool may show the orchestrator as is: it names what went
 * wrong in words the agent can act on. Every agent-facing error extends it,
 * so the tool guard needs to know only this one class. Any other error is
 * unexpected and propagates to bb's own logging.
 */
export class SupervisorError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SupervisorError";
  }
}
