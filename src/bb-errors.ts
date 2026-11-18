/**
 * How the plugin reads errors from bb's thread API. Both the orchestrator
 * and the supervisor must tell "this thread is gone" apart from a passing
 * failure, and they must agree on how: a gone thread is replaced or its
 * ticket fails, a passing failure changes nothing.
 */

import { THREAD_NOT_FOUND_CODE } from "./constants.ts";

/**
 * Whether a thread call failed because the thread is gone. The SDK does not
 * export its HTTP error class, so this reads the error's `code` field,
 * never its message text.
 */
function isThreadGone(cause: unknown): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    (cause as { code?: unknown }).code === THREAD_NOT_FOUND_CODE
  );
}

export { isThreadGone };
