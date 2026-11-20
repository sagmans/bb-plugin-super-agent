/**
 * Raised when the plugin's own tool set is inconsistent: a schema the
 * advertised form cannot express, or a role list that names other tools than
 * the registered ones. It stops the plugin load, because a thread that starts
 * with a wrong tool set fails later and far from the cause.
 */
export class ToolRegistrationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ToolRegistrationError";
  }
}
