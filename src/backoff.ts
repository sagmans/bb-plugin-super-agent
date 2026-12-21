/**
 * Bounded retry with exponential backoff and jitter, for calls to bb that
 * can fail in passing (a restart, a busy host). The plugin retries only
 * calls that are safe to repeat; the caller says which failures can never
 * pass, so those end at once.
 */

import { BACKOFF_FACTOR, BACKOFF_JITTER_SHARE } from "./timing-constants.ts";

/** How often a call is tried, and how long the first wait is. */
interface RetryPolicy {
  /** Total tries, the first one included. */
  attempts: number;
  /** The wait before the second try; each later wait grows by `BACKOFF_FACTOR`. */
  baseDelayMs: number;
}

/** What the caller knows about its own failures. */
interface RetryHooks {
  /** A failure that no later try can pass, such as a thread bb no longer has. */
  isPermanent: (cause: unknown) => boolean;
  /** Called before each wait, so every retry is logged where the call is known. */
  onRetry: (retry: { attempt: number; delayMs: number; cause: unknown }) => void;
}

/**
 * The wait after the given failed attempt (1-based). The random share
 * keeps callers that failed together from retrying together.
 */
function backoffDelay(attempt: number, baseDelayMs: number): number {
  const full = baseDelayMs * BACKOFF_FACTOR ** (attempt - 1);
  const fixed = full * (1 - BACKOFF_JITTER_SHARE);
  return Math.round(fixed + Math.random() * full * BACKOFF_JITTER_SHARE);
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resume) => {
    setTimeout(resume, milliseconds);
  });
}

/**
 * Runs `call` until it succeeds, fails for good, or the policy's attempts
 * are used up; then the last failure is thrown as it is, so the caller
 * logs it once with its own context.
 */
async function withRetry<T>(
  policy: RetryPolicy,
  hooks: RetryHooks,
  call: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: a retry must follow the failure of the try before it.
      return await call();
    } catch (cause) {
      if (attempt >= policy.attempts || hooks.isPermanent(cause)) {
        throw cause;
      }
      const delayMs = backoffDelay(attempt, policy.baseDelayMs);
      hooks.onRetry({ attempt, delayMs, cause });
      await wait(delayMs);
    }
  }
}

export { type RetryPolicy, withRetry };
