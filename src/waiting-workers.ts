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
 * A waiting worker is looked at again when any thread in bb ends a turn
 * or fails (a lifecycle-owned thread has no parent link to follow), after
 * `graceMs`, so the worker can start its next turn first; and every
 * `recheckMs`, for a thread archived or deleted with no turn end. The look
 * is the supervisor's own reconcile of the worker, so a worker that runs
 * again is left alone and one still idle settles by the same rules as a
 * live turn end. Past `maxWaitMs` the turn settles whatever still runs.
 * The ticket keeps its worker slot meanwhile: its worker is not done.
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
  /** Workers whose last turn ended while their tree ran. */
  private readonly waiting = new Set<string>();
  /** When each worker began to wait, for `maxWaitMs`; kept across looks until its turn settles. */
  private readonly since = new Map<string, number>();
  /**
   * Counts thread ends, so a lookup can tell that one came while it read
   * bb: the worker was not tracked yet, so that end scheduled no look.
   */
  private threadEnds = 0;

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
   * runs, in which case the turn is held and the worker tracked. When bb
   * cannot answer, the tree is too large for one lookup, or the wait limit
   * has passed, the turn settles as it did before this check, so neither a
   * bb fault nor a thread that never ends holds a ticket for good.
   */
  async holdForStartedThreads(workerThreadId: string, ticketId: string): Promise<boolean> {
    const fields = { ticketId, threadId: workerThreadId };
    const endsBefore = this.threadEnds;
    const running = await this.runningThreads(workerThreadId, fields);
    if (running.includes(workerThreadId)) {
      // The worker went on meanwhile: any wait of its own starts again later.
      this.since.delete(workerThreadId);
    }
    const startedAt = this.since.get(workerThreadId) ?? Date.now();
    if (running.length > 0 && Date.now() - startedAt >= this.timings.maxWaitMs) {
      this.bb.log.warn(withFields("worker wait limit reached", { ...fields, running }));
    }
    if (running.length === 0 || Date.now() - startedAt >= this.timings.maxWaitMs) {
      this.forget(workerThreadId);
      return false;
    }
    this.bb.log.info(withFields("worker waits on started threads", { ...fields, running }));
    this.waiting.add(workerThreadId);
    this.since.set(workerThreadId, startedAt);
    this.checks.schedule(recheckKey(workerThreadId), this.timings.recheckMs, () =>
      this.lookAgain(workerThreadId),
    );
    if (this.threadEnds !== endsBefore) {
      this.scheduleGrace(workerThreadId);
    }
    return true;
  }

  /**
   * Any thread ended a turn or failed: each waiting worker is looked at
   * after the grace. A look already pending keeps its time, so a stream
   * of turn ends elsewhere in bb cannot keep pushing it back.
   */
  onThreadEnded(): void {
    this.threadEnds += 1;
    for (const workerThreadId of this.waiting) {
      this.scheduleGrace(workerThreadId);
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

  private scheduleGrace(workerThreadId: string): void {
    const key = graceKey(workerThreadId);
    if (!this.checks.isPending(key)) {
      this.checks.schedule(key, this.timings.graceMs, () => this.lookAgain(workerThreadId));
    }
  }

  /**
   * The worker's turn settled, or is about to: nothing about its wait is
   * kept. The supervisor calls it for every settle, reported ones too.
   */
  forget(workerThreadId: string): void {
    this.waiting.delete(workerThreadId);
    this.since.delete(workerThreadId);
  }

  /**
   * Untracks the worker before the look: one still waiting is tracked
   * again by the turn end the look settles, and one running again or
   * with no open ticket needs no more looks. Its wait start stays, so
   * the limit counts from its first held turn end.
   */
  private lookAgain(workerThreadId: string): void {
    this.waiting.delete(workerThreadId);
    this.look(workerThreadId).catch((cause: unknown) => {
      this.bb.log.error(
        withFields("waiting worker look failed", {
          threadId: workerThreadId,
          cause: String(cause),
        }),
      );
    });
  }
}

export { WaitingWorkers, type WaitTimings };
