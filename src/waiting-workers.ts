/**
 * Keeps a ticket Working while its worker waits for threads it started.
 *
 * A worker may end a turn with no report only to wait for threads it
 * started, such as review threads, and go on in a new turn when they
 * finish (seen in real bb: a worker ended its turn while its two reviewer
 * threads ran, and its ticket showed "Ready for review" to the user). Such
 * a turn end is not a result, so the supervisor asks this module first and
 * settles the turn only when nothing the worker started still runs.
 *
 * The threads are the worker's tree as bb ties it (see `readThreadTree`):
 * children and lifecycle-owned threads. A thread the worker started with
 * no link cannot be seen, so its turn end settles as before.
 *
 * A waiting worker is looked at again when any thread in bb ends a turn or
 * fails (a lifecycle-owned thread has no parent link to follow), after
 * `graceMs`, so the worker can start its next turn first; and every
 * `recheckMs`, for a thread archived or deleted with no turn end. The look
 * is the supervisor's own reconcile of the worker, so a worker that is
 * running again is left alone and one still idle settles by the same
 * rules as a live turn end. The ticket keeps its worker slot meanwhile:
 * its worker is not done.
 *
 * The set lives in memory only. A plugin load reconciles every working
 * ticket, which asks this module again.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { NO_QUEUED_WORK, THREAD_STATUS_FAILED, THREAD_STATUS_IDLE } from "./constants.ts";
import { DelayedChecks } from "./delayed-checks.ts";
import { withFields } from "./log.ts";
import { type BbThreadRow, readThreadTree } from "./thread-tree.ts";

/** How long a waiting worker gets before it is looked at again; see the module comment. */
interface WaitTimings {
  graceMs: number;
  recheckMs: number;
}

/** Separate keys, so a recheck never pushes back a grace look, nor the other way round. */
const graceKey = (workerThreadId: string) => `grace:${workerThreadId}`;
const recheckKey = (workerThreadId: string) => `recheck:${workerThreadId}`;

/** The thread runs a turn, or has a message waiting to run one. A failed thread runs nothing. */
const runs = (row: BbThreadRow): boolean =>
  (row.status !== THREAD_STATUS_IDLE && row.status !== THREAD_STATUS_FAILED) ||
  row.queuedWork !== NO_QUEUED_WORK;

class WaitingWorkers {
  private readonly bb: BbPluginApi;
  private readonly timings: WaitTimings;
  /** The supervisor's reconcile of one worker; it never rejects. */
  private readonly look: (workerThreadId: string) => Promise<void>;
  private readonly checks = new DelayedChecks();
  /** Workers whose last turn ended while threads they started ran. */
  private readonly waiting = new Set<string>();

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
   * Whether threads the worker started still run, for a turn that ended
   * with no report; while they do, the worker is tracked. When bb cannot
   * answer, or the tree is too large for one lookup, the turn settles as
   * it did before this check, so a bb fault never holds a ticket.
   */
  async waitsOnStartedThreads(workerThreadId: string, ticketId: string): Promise<boolean> {
    const fields = { ticketId, threadId: workerThreadId };
    let rows: BbThreadRow[] | null;
    try {
      rows = await readThreadTree(this.bb, workerThreadId);
    } catch (cause) {
      this.bb.log.warn(
        withFields("started threads lookup failed", { ...fields, cause: String(cause) }),
      );
      rows = null;
    }
    const running = (rows ?? []).filter((row) => row.id !== workerThreadId && runs(row));
    if (running.length === 0) {
      this.waiting.delete(workerThreadId);
      return false;
    }
    this.bb.log.info(
      withFields("worker waits on started threads", {
        ...fields,
        running: running.map((row) => row.id),
      }),
    );
    this.waiting.add(workerThreadId);
    this.checks.schedule(recheckKey(workerThreadId), this.timings.recheckMs, () =>
      this.lookAgain(workerThreadId),
    );
    return true;
  }

  /**
   * Any thread ended a turn or failed: each waiting worker is looked at
   * after the grace. A look already pending keeps its time, so a stream
   * of turn ends elsewhere in bb cannot keep pushing it back.
   */
  onThreadEnded(): void {
    for (const workerThreadId of this.waiting) {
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
   * Forgets the worker before the look: a worker still waiting is tracked
   * again by the turn end the look settles, and one running again or with
   * no open ticket needs no more looks.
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
