/**
 * Raised by `KeyedLock`, in its own file as every error class of the plugin
 * is, so a caller can tell a wait that was too long from a failed operation.
 */

/** A caller gave up waiting for the operations ahead of it; its own operation never ran. */
export class LockTimeoutError extends Error {
  constructor(key: string, waitedMs: number) {
    super(`Gave up waiting for the lock "${key}" after ${waitedMs} ms.`);
    this.name = "LockTimeoutError";
  }
}
