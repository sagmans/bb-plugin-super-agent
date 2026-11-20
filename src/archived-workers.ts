/**
 * What an archive of a worker thread does to its ticket. A worker is a
 * regular thread, so the user can archive it like any other, and bb
 * accepts no message for an archived thread: an open ticket could never
 * move again. The archive is therefore the user's own close of the
 * ticket.
 *
 * bb lets the user undo an archive for a short time and keeps a running
 * turn alive meanwhile. The close waits for that time, so Undo brings the
 * thread back with its ticket and its turn. bb sends no event when the
 * time ends, so the check runs again by itself.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isThreadGone } from "./bb-errors.ts";
import { WORKER_ARCHIVED_REASON } from "./constants.ts";
import { DelayedChecks } from "./delayed-checks.ts";
import { withFields } from "./log.ts";
import { isOpen } from "./ticket-transitions.ts";
import type { TicketStore } from "./tickets.ts";
import type { WorkerControl } from "./worker-control.ts";

/** What one look at an archived worker found. */
type ArchiveLook =
  /** The ticket stays: it is not open with this worker, or bb has no archived thread for it. */
  | { kind: "kept" }
  /** The user can still undo the archive for `leftMs`. */
  | { kind: "undoable"; leftMs: number }
  | { kind: "closed" };

/** What the archive rule needs from the supervisor. */
interface ArchiveRules {
  /** How long after an archive the user can undo it; see `ARCHIVE_UNDO_GRACE_MS`. */
  undoGraceMs: number;
  /** Releases the worker of a ticket this closed; the supervisor owns worker slots and the queue. */
  onClosed: (ticketId: string) => Promise<void>;
}

class ArchivedWorkers {
  private readonly bb: BbPluginApi;
  private readonly store: TicketStore;
  private readonly control: WorkerControl;
  private readonly undoGraceMs: number;
  private readonly onClosed: (ticketId: string) => Promise<void>;
  /** Second looks, keyed by thread id, for archives that can still be undone. */
  private readonly checks = new DelayedChecks();

  constructor(
    bb: BbPluginApi,
    store: TicketStore,
    control: WorkerControl,
    { undoGraceMs, onClosed }: ArchiveRules,
  ) {
    this.bb = bb;
    this.store = store;
    this.control = control;
    this.undoGraceMs = undoGraceMs;
    this.onClosed = onClosed;
  }

  /**
   * bb says a thread is archived: an event, or a lookup at load. The
   * worker of an open ticket closes that ticket as the Close button does,
   * once the archive can no longer be undone; a later message resumes
   * it. The close sends no notice, unless it was its thread's last open
   * ticket (see `Supervisor.promptIdleOwner`). The plugin's own archive
   * of a released worker finds its ticket closed already and changes
   * nothing.
   */
  async check(threadId: string): Promise<void> {
    const ticket = this.store.openTicketByWorker(threadId);
    if (ticket === undefined) {
      return;
    }
    const look = await this.control.exclusive(ticket.id, () => this.look(ticket.id, threadId));
    if (look.kind === "undoable") {
      this.checks.schedule(threadId, look.leftMs, () => {
        this.check(threadId).catch((cause: unknown) => {
          // The ticket stays open with an archived worker; the next load checks it again.
          this.bb.log.error(
            withFields("archive check failed", {
              ticketId: ticket.id,
              threadId,
              cause: String(cause),
            }),
          );
        });
      });
      return;
    }
    if (look.kind === "closed") {
      this.bb.log.info(
        withFields("ticket closed", {
          ticketId: ticket.id,
          threadId,
          reason: WORKER_ARCHIVED_REASON,
        }),
      );
      await this.onClosed(ticket.id);
    }
  }

  /** Drops the pending second looks; called when bb unloads the plugin. */
  dispose(): void {
    this.checks.dispose();
  }

  /**
   * One look, inside the ticket's lock. The archive is read from bb here,
   * never taken from the event: the event of an earlier release can
   * arrive after the user's next message has unarchived the worker and
   * reopened the ticket, and that ticket must stay open.
   */
  private async look(ticketId: string, threadId: string): Promise<ArchiveLook> {
    const ticket = this.store.ticket(ticketId);
    const linked = ticket !== undefined && isOpen(ticket) && ticket.workerThreadId === threadId;
    const archivedAt = linked ? await this.archivedAt(threadId) : null;
    if (archivedAt === null) {
      return { kind: "kept" };
    }
    // Never longer than one window: a clock set back after the archive
    // would name a wait longer than a timer can hold, and such a timer
    // fires at once, again and again.
    const leftMs = Math.min(archivedAt + this.undoGraceMs - Date.now(), this.undoGraceMs);
    if (leftMs > 0) {
      return { kind: "undoable", leftMs };
    }
    return (await this.store.close(ticketId)) === undefined ? { kind: "kept" } : { kind: "closed" };
  }

  /** When bb put the thread in its archive, or null: not archived, or gone. */
  private async archivedAt(threadId: string): Promise<number | null> {
    try {
      return (await this.bb.sdk.threads.get({ threadId })).archivedAt;
    } catch (cause) {
      if (isThreadGone(cause)) {
        // The delete event, or the next lookup, fails the ticket.
        return null;
      }
      throw cause;
    }
  }
}

export { ArchivedWorkers };
