/**
 * Keeps a ticket Working while its worker waits for threads it started.
 *
 * A worker may end a turn with no report only to wait for threads it
 * started, such as review threads, and go on in a new turn when they
 * finish (seen in real bb: a worker ended its turn while its two reviewer
 * threads ran, and its ticket showed "Ready for review" to the user). Such
 * a turn end is not a result. The supervisor hands every turn end to
 * `settleTurnEnd`, which alone decides whether the turn settles now or
 * waits, and ends the wait when it settles, so a wait has one owner.
 *
 * The tree is the worker and the threads bb ties to it (see
 * `readThreadTree`): children and lifecycle-owned threads. The worker's
 * own row counts too, so a turn that started while the tree was read is
 * never settled by the turn end before it. A thread the worker started
 * with no link cannot be seen, so its turn end settles as before.
 *
 * A wait lasts from the first held turn end until the worker's next turn
 * starts (`forget`, on bb's turn start) or its turn settles. Meanwhile the
 * worker is looked at again: after `graceMs` when any thread in bb ends a
 * turn, fails, or is archived or deleted (a lifecycle-owned thread has no
 * parent link to follow), so the worker can start its next turn first;
 * every `recheckMs`, for a thread that stops with no event and for a look
 * that failed; and once the limit `maxWaitMs` is reached, when the turn
 * settles whatever still runs. Each look is the supervisor's own reconcile
 * of the worker, so a worker that runs again is left alone and one still
 * idle comes back here. The ticket keeps its worker slot meanwhile: its
 * worker is not done.
 *
 * The state lives in memory only. A plugin load reconciles every working
 * ticket, which comes back here, and starts the wait limit anew.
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

/** One key family per kind of look, so none pushes back another. */
const graceKey = (workerThreadId: string) => `grace:${workerThreadId}`;
const recheckKey = (workerThreadId: string) => `recheck:${workerThreadId}`;
const limitKey = (workerThreadId: string) => `limit:${workerThreadId}`;

class WaitingWorkers {
  private readonly bb: BbPluginApi;
  private readonly timings: WaitTimings;
  /** The supervisor's reconcile of one worker; a rejection is logged. */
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
   * A worker's turn ended: settles it with `settle`, unless the turn
   * `mayWait` (it ended with no report) and the worker's tree still runs,
   * in which case nothing is settled. Returns what `settle` returned, or
   * undefined while the turn waits. A settle ends the wait; one that
   * settled nothing (the ticket changed since the turn end) leaves the
   * wait and its looks in place.
   */
  async settleTurnEnd<T>(
    turn: { workerThreadId: string; ticketId: string; mayWait: boolean },
    settle: () => Promise<T | undefined>,
  ): Promise<T | undefined> {
    const { workerThreadId, ticketId, mayWait } = turn;
    if (mayWait && (await this.holds(workerThreadId, ticketId))) {
      return undefined;
    }
    const settled = await settle();
    if (settled === undefined) {
      this.scheduleRecheck(workerThreadId);
    } else {
      this.forget(workerThreadId);
    }
    return settled;
  }

  /** Whether the worker waits now, so its idle state is not a finished turn. */
  isWaiting(workerThreadId: string): boolean {
    return this.waiting.has(workerThreadId);
  }

  /** The worker started a turn: its wait is over, and pending looks find nothing to do. */
  forget(workerThreadId: string): void {
    this.waiting.delete(workerThreadId);
  }

  /**
   * A thread ended a turn, failed, or left bb: each waiting worker is
   * looked at after the grace. A look already pending keeps its time, so
   * a stream of such events elsewhere in bb cannot keep pushing it back.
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

  /**
   * Whether the worker's tree still runs and the wait limit has not
   * passed. The worker is tracked from before the lookup, so a thread that
   * ends during it schedules a look. When bb cannot answer, or the tree is
   * too large for one lookup, nothing holds, so a bb fault never keeps a
   * ticket. When the worker itself runs, its last turn end is gone by: a
   * later wait of it counts from its own start.
   */
  private async holds(workerThreadId: string, ticketId: string): Promise<boolean> {
    const fields = { ticketId, threadId: workerThreadId };
    if (!this.waiting.has(workerThreadId)) {
      this.start(workerThreadId);
    }
    const running = await this.runningThreads(workerThreadId, fields);
    if (running.length === 0) {
      return false;
    }
    if (running.includes(workerThreadId)) {
      this.start(workerThreadId);
    }
    const startedAt = this.waiting.get(workerThreadId) ?? Date.now();
    if (Date.now() - startedAt >= this.timings.maxWaitMs) {
      this.bb.log.warn(withFields("worker wait limit reached", { ...fields, running }));
      return false;
    }
    this.bb.log.info(withFields("worker waits on started threads", { ...fields, running }));
    this.scheduleRecheck(workerThreadId);
    return true;
  }

  /** Starts the worker's wait clock and the one look at its limit. */
  private start(workerThreadId: string): void {
    this.waiting.set(workerThreadId, Date.now());
    this.checks.schedule(limitKey(workerThreadId), this.timings.maxWaitMs, () =>
      this.lookAgain(workerThreadId),
    );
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
