/**
 * Checks that run later, at most one per key, for a moment bb sends no
 * event for. A plugin that is reloaded or turned off must drop them, or
 * the old instance would change tickets that the new one owns.
 */

class DelayedChecks {
  /** The pending checks; null once disposed, so none can be added after that. */
  private timers: Map<string, ReturnType<typeof setTimeout>> | null = new Map();

  /** Runs `check` after `delayMs`; a newer check for the same key replaces the older one. */
  schedule(key: string, delayMs: number, check: () => void): void {
    const { timers } = this;
    if (timers === null) {
      return;
    }
    clearTimeout(timers.get(key));
    const timer = setTimeout(() => {
      timers.delete(key);
      check();
    }, delayMs);
    // A pending check must not keep the process alive; a load catches up on it.
    timer.unref();
    timers.set(key, timer);
  }

  /**
   * Whether a check for `key` still waits to run, so a caller that must
   * not push a pending check later can leave it as it is.
   */
  isPending(key: string): boolean {
    return this.timers?.has(key) ?? false;
  }

  /** Drops every pending check, and takes no new one. */
  dispose(): void {
    for (const timer of this.timers?.values() ?? []) {
      clearTimeout(timer);
    }
    this.timers = null;
  }
}

export { DelayedChecks };
