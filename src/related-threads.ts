/**
 * Clears the threads a worker started for its ticket once the ticket
 * closes, so finished review, audit and per-issue threads do not pile up
 * after the work they served.
 *
 * bb already archives a worker's whole thread tree with it: children,
 * nested and hidden ones, and threads whose lifecycle it owns (seen in
 * real bb: one archive call took all of them). A thread the worker starts
 * with no link, such as a thread for another Linear issue, bb cannot tie
 * to the worker, so the worker names it in its report
 * (`Ticket.relatedThreads`) and this module archives it. bb's archive of
 * that thread takes its own tree along.
 *
 * Moving such a thread under the worker (`threads.update` with a parent)
 * would let bb's own archive take it, but it would also move a per-issue
 * thread out of its place in the sidebar and send its outcomes to the
 * worker, so the plugin only archives.
 *
 * The ids come from an agent, and an archive can remove a workspace, so
 * each archive is guarded. The thread must be newer than its oldest
 * ticket, done, and never a Super Agent thread or a worker or related
 * thread of an open ticket. Done means more than a turn end: nothing
 * waits on the user, nothing is queued, the user has read its latest
 * result, and every thread bb's archive would take along is idle with
 * nothing waiting either. A failed thread anywhere in that tree keeps it
 * in view. bb lists no hidden thread tied only by lifecycle, so such a
 * thread is not checked.
 *
 * A thread that is not done yet gets another look after each close, each
 * turn end in bb (a lifecycle-owned thread has no parent link to follow,
 * so any turn end counts) and when the plugin loads. One look runs at a
 * time. Each thread is archived at most once: after the archive, or when
 * it can never qualify, the tickets forget it, so a thread the user
 * brings back stays.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isThreadGone } from "./bb-errors.ts";
import {
  MAX_THREAD_IDS_PER_LOOKUP,
  THREAD_STATUS_FAILED,
  THREAD_STATUS_IDLE,
} from "./constants.ts";
import { withFields } from "./log.ts";
import type { Ticket } from "./ticket-model.ts";
import { isOpen } from "./ticket-transitions.ts";
import type { TicketStore } from "./tickets.ts";
import type { WorkerControl } from "./worker-control.ts";

type BbThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
type BbThreadRow = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];

/** bb's `queuedWork` of a thread with no message waiting to run. */
const NO_QUEUED_WORK = "none";

/** What the thread's tree says, read in one look. */
type TreeState = "done" | "failed" | "too large" | "busy";

/** What a look needs of `WorkerControl`: which tickets and workers an operation holds now. */
type HeldWork = Pick<WorkerControl, "isBusy" | "isWaking">;

/**
 * What one look at a related thread decided. `wait` keeps it tracked for
 * a later look; `drop` forgets it, because it can never qualify.
 */
type Decision =
  | { kind: "archive" }
  | { kind: "wait"; reason: "busy" | "ticket resumed" | "ticket busy" | "ticket gone" }
  | {
      kind: "drop";
      reason: "gone" | "archived" | "older than ticket" | "in use" | "failed" | "too large";
    };

class RelatedThreads {
  private readonly bb: BbPluginApi;
  private readonly store: TicketStore;
  /** Which tickets and workers an operation holds now, such as a resume that reopens a ticket. */
  private readonly control: HeldWork;
  /** The look that runs now, if any; see `recheck`. */
  private running: Promise<void> | null = null;
  /** A look was asked for while one ran: it runs once more after it. */
  private again = false;

  constructor(bb: BbPluginApi, store: TicketStore, control: HeldWork) {
    this.bb = bb;
    this.store = store;
    this.control = control;
  }

  /**
   * Looks at every related thread that a closed ticket still tracks, and
   * archives those that are done. Called after a close, on every turn end
   * in bb, and on load, so calls overlap: one look runs at a time, and
   * calls during it share one more look after it. With no thread tracked,
   * no bb call is made. It never rejects: each failure is logged and its
   * thread stays tracked.
   */
  recheck(): Promise<void> {
    if (this.running !== null) {
      this.again = true;
      return this.running;
    }
    this.running = this.lookUntilSettled();
    return this.running;
  }

  /**
   * Clears `running` in the same step as the last `takeAgain`, so a call
   * between them cannot join a look that has already ended.
   */
  private async lookUntilSettled(): Promise<void> {
    this.again = false;
    try {
      do {
        // biome-ignore lint/performance/noAwaitInLoops: each look must end before the next starts.
        await this.lookOnce();
      } while (this.takeAgain());
    } finally {
      this.running = null;
    }
  }

  /** Whether a look was asked for during the last one; clears the ask. */
  private takeAgain(): boolean {
    const asked = this.again;
    this.again = false;
    return asked;
  }

  private async lookOnce(): Promise<void> {
    // A thread several closed tickets name is judged by the oldest of
    // them: the thread is newer than at least that one.
    const owners = new Map<string, Ticket>();
    for (const ticket of this.store.allTickets().filter((each) => !isOpen(each))) {
      for (const threadId of ticket.relatedThreads) {
        const known = owners.get(threadId);
        if (known === undefined || ticket.createdAt < known.createdAt) {
          owners.set(threadId, ticket);
        }
      }
    }
    await Promise.all([...owners].map(([threadId, owner]) => this.archiveIfDone(threadId, owner)));
  }

  private async archiveIfDone(threadId: string, ticket: Ticket): Promise<void> {
    const fields = { ticketId: ticket.id, threadId };
    try {
      const decision = await this.decide(threadId, ticket);
      if (decision.kind === "wait") {
        // Debug only: a waiting thread is looked at on every turn end in bb.
        this.bb.log.debug(
          withFields("related thread kept", { ...fields, reason: decision.reason }),
        );
        return;
      }
      if (decision.kind === "archive") {
        await this.bb.sdk.threads.archive({ threadId });
        this.bb.log.info(withFields("related thread archived", fields));
      } else {
        this.bb.log.info(
          withFields("related thread dropped", { ...fields, reason: decision.reason }),
        );
      }
      await this.store.forgetRelatedThread(threadId);
    } catch (cause) {
      this.bb.log.warn(
        withFields("related thread archive failed", { ...fields, cause: String(cause) }),
      );
    }
  }

  /**
   * Reads the thread from bb first and checks the plugin's own state
   * last, with no wait between that check and the archive, so a ticket
   * resumed meanwhile keeps its thread.
   */
  private async decide(threadId: string, ticket: Ticket): Promise<Decision> {
    const thread = await this.liveThread(threadId);
    if (thread === null) {
      return { kind: "drop", reason: "gone" };
    }
    if (thread.archivedAt !== null) {
      return { kind: "drop", reason: "archived" };
    }
    // A thread from before the ticket cannot be one its worker started:
    // the id is wrong, or a prompt in the work tried to hide the user's thread.
    if (thread.createdAt < ticket.createdAt) {
      return { kind: "drop", reason: "older than ticket" };
    }
    const tree = await this.treeState(threadId);
    if (tree === "busy") {
      return { kind: "wait", reason: "busy" };
    }
    if (tree !== "done") {
      return { kind: "drop", reason: tree };
    }
    const current = this.store.ticket(ticket.id);
    if (current === undefined) {
      // Pruned during the look: the next look judges by the tickets left.
      return { kind: "wait", reason: "ticket gone" };
    }
    // Before `inUse`, which would drop a resumed ticket's own thread.
    if (isOpen(current)) {
      return { kind: "wait", reason: "ticket resumed" };
    }
    if (this.inUse(threadId)) {
      return { kind: "drop", reason: "in use" };
    }
    const owners = this.store.allTickets().filter((each) => each.relatedThreads.includes(threadId));
    if (owners.some((each) => this.control.isBusy(each.id))) {
      return { kind: "wait", reason: "ticket busy" };
    }
    return { kind: "archive" };
  }

  /** The thread as bb has it now, or null when it is gone. */
  private async liveThread(threadId: string): Promise<BbThread | null> {
    try {
      const thread = await this.bb.sdk.threads.get({ threadId });
      return thread.deletedAt === null ? thread : null;
    } catch (cause) {
      if (isThreadGone(cause)) {
        return null;
      }
      throw cause;
    }
  }

  /**
   * The state of the thread and everything bb's archive would take with
   * it: its descendants, hidden ones included, and the cascade bb names
   * (lifecycle-owned threads have no parent link). The thread's own row
   * must be among the rows, so a short answer never reads as done; a
   * descendant bb leaves out is deleted or archived, so it runs nothing.
   */
  private async treeState(threadId: string): Promise<TreeState> {
    const [descendants, cascade] = await Promise.all([
      this.bb.sdk.threads.experimental_listDescendants({
        threadIds: [threadId],
        includeHidden: true,
      }),
      this.bb.sdk.threads.experimental_listCascade({ threadIds: [threadId], action: "archive" }),
    ]);
    const tree = new Set([
      threadId,
      ...(descendants.threads[0]?.descendantIds ?? []),
      ...(cascade.threads[0]?.cascadeThreadIds ?? []),
    ]);
    if (tree.size > MAX_THREAD_IDS_PER_LOOKUP) {
      return "too large";
    }
    const rows = await this.bb.sdk.threads.list({
      threadIds: [...tree],
      includeHidden: true,
      limit: tree.size,
    });
    const root = rows.find((row) => row.id === threadId);
    if (root === undefined) {
      return "busy";
    }
    if (rows.some((row) => row.status === THREAD_STATUS_FAILED)) {
      return "failed";
    }
    return rows.every(settled) && isRead(root) ? "done" : "busy";
  }

  /** A thread the plugin still needs: a Super Agent thread, a worker being woken, or a worker or related thread of an open ticket. */
  private inUse(threadId: string): boolean {
    if (this.store.isOrchestratorThread(threadId) || this.control.isWaking(threadId)) {
      return true;
    }
    return this.store
      .openTickets()
      .some((open) => open.workerThreadId === threadId || open.relatedThreads.includes(threadId));
  }
}

/** The thread runs nothing and waits on nothing: no question, no permission, no queued message. */
const settled = (row: BbThreadRow): boolean =>
  row.status === THREAD_STATUS_IDLE &&
  !row.hasPendingInteraction &&
  row.queuedWork === NO_QUEUED_WORK;

/** The user has read the thread's latest result, so archiving it hides nothing unseen. */
const isRead = (row: BbThreadRow): boolean =>
  row.lastReadAt !== null && row.lastReadAt >= row.latestAttentionAt;

export { RelatedThreads };
