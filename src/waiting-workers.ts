/**
 * Keeps a ticket Working while its worker waits for threads it started.
 *
 * A worker may end a turn with no report only to wait for threads it
 * started, such as review threads, and go on in a new turn when they
 * finish (seen in real bb: a worker ended its turn while its two reviewer
 * threads ran, and its ticket showed "Ready for review" to the user). Such
 * a turn end is not a result, so the supervisor asks this module first and
 * settles the turn only when nothing in the worker's tree still runs.
 *
 * The tree is the worker and the threads bb ties to it (see
 * `readThreadTree`): children and lifecycle-owned threads. The worker's
 * own row counts too, so a turn that started while the tree was read is
 * never settled by the turn end before it. A thread the worker started
 * with no link cannot be seen, so its turn end settles as before.
 *
 * A wait lasts from the first held turn end until the worker's next turn
 * starts or its turn settles; the supervisor ends it then (`forget`).
 * Meanwhile the worker is looked at again when any thread in bb ends a
 * turn or fails (a lifecycle-owned thread has no parent link to follow),
 * after `graceMs`, so the worker can start its next turn first; and every
 * `recheckMs` until the wait ends, for a thread archived or deleted with
 * no turn end and for a look that failed. The look is the supervisor's
 * own reconcile of the worker, so a worker that runs again is left alone
 * and one still idle settles by the same rules as a live turn end. Past
 * `maxWaitMs` the turn settles whatever still runs. The ticket keeps its
 * worker slot meanwhile: its worker is not done.
 *
 * The state lives in memory only. A plugin load reconciles every working
 * ticket, which asks this module again, and starts the wait limit anew.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { DelayedChecks } from "./delayed-checks.ts";
import { withFields } from "./log.ts";
import { type BbThreadRow, readThreadTree, runsByItself } from "./thread-tree.ts";

/** How long a waiting worker gets before each look, and in all; see the module comment. */
interface WaitTimings {
  graceMs: number;
  recheckMs: number;
  maxWaitMs: number;
}

/** Separate keys, so a recheck never pushes back a grace look, nor the other way round. */
const graceKey = (workerThreadId: string) => `grace:${workerThreadId}`;
const recheckKey = (workerThreadId: string) => `recheck:${workerThreadId}`;

class WaitingWorkers {
  private readonly bb: BbPluginApi;
  private readonly timings: WaitTimings;
  /** The supervisor's reconcile of one worker; it never rejects. */
  private readonly look: (workerThreadId: string) => Promise<void>;
  private readonly checks = new DelayedChecks();
  /** When each waiting worker began to wait; the one record of a wait. */
  private readonly waiting = new Map<string, number>();

  constructor(
    bb: BbPluginApi,
    timings: WaitTimings,
    look: (workerThreadId: string) => Promise<void>,
  ) {
    this.bb = bb;
    this.timings = timings;
    this.look = look;
  }

  /**
   * For a turn that ended with no report: whether the worker's tree still
   * runs, in which case the turn is held. The worker is tracked from
   * before the lookup, so a thread that ends during it schedules a look.
   * When bb cannot answer, the tree is too large for one lookup, or the
   * wait limit has passed, the turn settles as it did before this check,
   * so neither a bb fault nor a thread that never ends holds a ticket for
   * good. The caller ends the wait (`forget`) once the turn settles.
   */
  async holdForStartedThreads(workerThreadId: string, ticketId: string): Promise<boolean> {
    const fields = { ticketId, threadId: workerThreadId };
    const startedAt = this.waiting.get(workerThreadId) ?? Date.now();
    this.waiting.set(workerThreadId, startedAt);
    const running = await this.runningThreads(workerThreadId, fields);
    if (running.length === 0) {
      return false;
    }
    if (Date.now() - startedAt >= this.timings.maxWaitMs) {
      this.bb.log.warn(withFields("worker wait limit reached", { ...fields, running }));
      return false;
    }
    this.bb.log.info(withFields("worker waits on started threads", { ...fields, running }));
    this.scheduleRecheck(workerThreadId);
    return true;
  }

  /**
   * The worker's turn started or settled: its wait is over. Looks still
   * pending find nothing to do.
   */
  forget(workerThreadId: string): void {
    this.waiting.delete(workerThreadId);
  }

  /**
   * Any thread ended a turn or failed: each waiting worker is looked at
   * after the grace. A look already pending keeps its time, so a stream
   * of turn ends elsewhere in bb cannot keep pushing it back.
   */
  onThreadEnded(): void {
    for (const workerThreadId of this.waiting.keys()) {
      const key = graceKey(workerThreadId);
      if (!this.checks.isPending(key)) {
        this.checks.schedule(key, this.timings.graceMs, () => this.lookAgain(workerThreadId));
      }
    }
  }

  /** Drops every pending look; the plugin entry calls it when bb unloads the plugin. */
  dispose(): void {
    this.checks.dispose();
  }

  /** Ids of the threads in the worker's tree that run, the worker included; none when bb cannot tell. */
  private async runningThreads(
    workerThreadId: string,
    fields: Record<string, string>,
  ): Promise<string[]> {
    let rows: BbThreadRow[] | null;
    try {
      rows = await readThreadTree(this.bb, workerThreadId);
    } catch (cause) {
      this.bb.log.warn(
        withFields("started threads lookup failed", { ...fields, cause: String(cause) }),
      );
      return [];
    }
    if (rows === null) {
      this.bb.log.warn(withFields("started threads too many to check", fields));
      return [];
    }
    return rows.filter(runsByItself).map((row) => row.id);
  }

  /** A turn end of a waiting worker settled nothing: the wait keeps its looks. */
  lookLater(workerThreadId: string): void {
    this.scheduleRecheck(workerThreadId);
  }

  /** Keeps one recheck pending while the wait lasts. */
  private scheduleRecheck(workerThreadId: string): void {
    const key = recheckKey(workerThreadId);
    if (this.waiting.has(workerThreadId) && !this.checks.isPending(key)) {
      this.checks.schedule(key, this.timings.recheckMs, () => this.lookAgain(workerThreadId));
    }
  }

  /**
   * Looks at a waiting worker. Whatever the look ends in, a wait that is
   * not over keeps a recheck pending, so a look that failed, or one that
   * found the worker running before its turn start was seen, is followed
   * by another.
   */
  private lookAgain(workerThreadId: string): void {
    if (!this.waiting.has(workerThreadId)) {
      return;
    }
    this.look(workerThreadId)
      .catch((cause: unknown) => {
        this.bb.log.error(
          withFields("waiting worker look failed", {
            threadId: workerThreadId,
            cause: String(cause),
          }),
        );
      })
      .finally(() => this.scheduleRecheck(workerThreadId));
  }
}

export { WaitingWorkers, type WaitTimings };
