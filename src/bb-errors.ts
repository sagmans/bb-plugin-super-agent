/**
 * How the plugin reads errors from bb's thread API. Both the orchestrator
 * and the supervisor must tell "this thread is gone" apart from a passing
 * failure, and they must agree on how: a gone thread is replaced or its
 * ticket fails, a passing failure changes nothing.
 */

import { RETRY_WAITING_CODE, THREAD_NOT_FOUND_CODE } from "./constants.ts";

/**
 * The SDK does not export its HTTP error class, so a failure is told apart
 * by the error's `code` field, never by its message text.
 */
function hasCode(cause: unknown, code: string): boolean {
  return typeof cause === "object" && cause !== null && (cause as { code?: unknown }).code === code;
}

/** Whether a thread call failed because the thread is gone. */
const isThreadGone = (cause: unknown) => hasCode(cause, THREAD_NOT_FOUND_CODE);

/**
 * Whether a rerun was refused because bb already holds one for that turn.
 * That is no failure of the worker: bb runs the turn again by itself.
 */
const isRetryWaiting = (cause: unknown) => hasCode(cause, RETRY_WAITING_CODE);

export { isRetryWaiting, isThreadGone };
