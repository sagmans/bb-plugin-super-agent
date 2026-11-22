/**
 * One operation at a time per key. `WorkerControl` uses it per ticket, so
 * that waking a worker and releasing it never interleave: bb applies
 * archive, stop, unarchive and send as separate calls, and a release that
 * lands after a wake would stop a worker the user has just resumed.
 */

import { LockTimeoutError } from "./lock-timeout-error.ts";

/**
 * A lock per key, held in memory for the life of the plugin process. Keys
 * are independent, and a key with nothing queued takes no memory.
 */
class KeyedLock {
  /** Per key, a promise that settles when every operation queued so far has ended. */
  private readonly tails = new Map<string, Promise<void>>();
  private readonly waitMs: number;

  /** `waitMs` bounds the wait, so one hung operation cannot hold later callers forever. */
  constructor(waitMs: number) {
    this.waitMs = waitMs;
  }

  /**
   * Runs `task` after every earlier operation on `key` has ended. Throws
   * `LockTimeoutError`, without running `task`, when the wait is too long.
   */
  async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Later callers wait for every earlier one, even one that gave up
    // waiting, so a timeout never lets two operations overlap.
    const tail = previous.then(() => held);
    this.tails.set(key, tail);
    this.forgetWhenIdle(key, tail);
    try {
      await this.waitFor(previous, key);
      return await task();
    } finally {
      release();
    }
  }

  /** Whether an operation on `key` runs or waits now. */
  isHeld(key: string): boolean {
    return this.tails.has(key);
  }

  /**
   * Removes the entry of `key` once `tail` has ended and nothing was queued
   * after it. It must wait for the tail, not for the caller: a caller that
   * gave up waiting returns while an earlier operation still runs, and
   * removing the entry then would let the next caller run beside it.
   */
  private forgetWhenIdle(key: string, tail: Promise<void>): void {
    const forget = () => {
      if (this.tails.get(key) === tail) {
        this.tails.delete(key);
      }
    };
    // A tail never rejects: it is built only from release promises.
    tail.then(forget, forget);
  }

  /** Waits for the earlier operations, at most `waitMs`; the timer never outlives the wait. */
  private async waitFor(previous: Promise<void>, key: string): Promise<void> {
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new LockTimeoutError(key, Date.now() - started));
      }, this.waitMs);
    });
    try {
      await Promise.race([previous, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}

export { KeyedLock };
