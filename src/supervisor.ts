/**
 * The supervisor connects tickets to bb threads. It owns the one rule that
 * keeps the orchestrator free: nothing here ever waits for a worker.
 * Dispatch spawns (or queues) and returns at once; worker results come back
 * later through thread lifecycle events and are posted to the orchestrator
 * as short notices. Every stage change goes through a named store
 * transition, so this file decides what happens next, never how a ticket
 * changes.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  NOTE_LAUNCH_FAILED,
  NOTE_NO_REPORT,
  NOTE_TURN_FAILED,
  NOTE_WORKER_DELETED,
  ROLE_WORKER,
  TURN_FAILED_SUMMARY,
  WORKER_DELETED_SUMMARY,
} from "./constants.ts";
import { withFields } from "./log.ts";
import type { Orchestrator } from "./orchestrator.ts";
import type { ResolvedProject } from "./projects.ts";
import { workerBrief } from "./prompts.ts";
import { SupervisorError } from "./supervisor-error.ts";
import type { Ticket } from "./ticket-model.ts";
import type { TicketStore } from "./tickets.ts";
import { environmentFor, isThreadGone, releaseWorker } from "./workers.ts";

class Supervisor {
  private readonly bb: BbPluginApi;
  private readonly store: TicketStore;
  private readonly orchestrator: Orchestrator;
  /** Read on each drain, because the setting can change while the plugin runs. */
  private readonly maxWorkers: () => number;

  constructor(
    bb: BbPluginApi,
    store: TicketStore,
    orchestrator: Orchestrator,
    maxWorkers: () => number,
  ) {
    this.bb = bb;
    this.store = store;
    this.orchestrator = orchestrator;
    this.maxWorkers = maxWorkers;
  }

  /** Records a ticket and starts it now or queues it; never waits for the worker. */
  async dispatch(args: {
    title: string;
    brief: string;
    project: ResolvedProject;
  }): Promise<Ticket> {
    const created = await this.store.createTicket({
      title: args.title,
      brief: args.brief,
      projectId: args.project.id,
      projectName: args.project.name,
      createdProject: args.project.created,
      // Parallel tickets on one repository must not share a checkout.
      useWorktree: args.project.hasGitRemote,
    });
    await this.drainQueue();
    return this.store.ticket(created.id) ?? created;
  }

  /** Starts queued tickets while worker slots are free; safe to run from many callers at once. */
  async drainQueue(): Promise<void> {
    let next = await this.store.claimNextQueued(this.maxWorkers());
    while (next !== undefined) {
      // biome-ignore lint/performance/noAwaitInLoops: one launch at a time keeps spawn load bounded; the claim, not this order, enforces the limit.
      await this.launch(next);
      next = await this.store.claimNextQueued(this.maxWorkers());
    }
  }

  /** Delivers a user follow-up to the ticket's worker, or restarts a ticket that has none. */
  async message(ticketId: string, text: string): Promise<Ticket> {
    const outcome = await this.store.followUp(ticketId, text);
    switch (outcome.kind) {
      case "missing":
        throw new SupervisorError(`No ticket ${ticketId}.`);
      case "closed":
        throw new SupervisorError(`Ticket ${ticketId} is closed. Dispatch a new ticket instead.`);
      case "starting":
        throw new SupervisorError(
          `Ticket ${ticketId} is starting its worker. Send the message again in a moment.`,
        );
      case "queued":
        await this.drainQueue();
        return this.store.ticket(ticketId) ?? outcome.ticket;
      default:
        break;
    }
    try {
      // A person's message takes the extra slot dsh allows, so it is never
      // held back by the concurrency limit.
      await this.bb.sdk.threads.send({
        threadId: outcome.workerThreadId,
        mode: "auto",
        input: [{ type: "text", text, mentions: [] }],
      });
    } catch (cause) {
      await this.store.revertFollowUp(ticketId, outcome.undo);
      throw new SupervisorError(`Could not deliver the message to ticket ${ticketId}.`, { cause });
    }
    const latest = this.store.ticket(ticketId);
    if (latest?.stage === "done") {
      // A close released the worker while the send ran; the message just
      // woke it again, so it must be stopped once more.
      await releaseWorker(this.bb, outcome.workerThreadId, ticketId);
    }
    return latest ?? outcome.ticket;
  }

  /** Closes a ticket and releases its worker runtime; the thread is kept for history. */
  async close(ticketId: string): Promise<Ticket> {
    const closed = await this.store.close(ticketId);
    const ticket = closed ?? this.store.ticket(ticketId);
    if (ticket === undefined) {
      throw new SupervisorError(`No ticket ${ticketId}.`);
    }
    if (closed?.workerThreadId) {
      await releaseWorker(this.bb, closed.workerThreadId, ticketId);
    }
    await this.drainQueue();
    return ticket;
  }

  /** A worker ended its turn: settle the stage, tell the orchestrator, free the slot. */
  async onWorkerIdle(threadId: string, lastAssistantText: string | null): Promise<void> {
    const settled = await this.store.settleTurn(threadId, lastAssistantText);
    if (settled === undefined) {
      return;
    }
    const { ticket, reported } = settled;
    await this.orchestrator.notify(ticket, reported ? null : NOTE_NO_REPORT);
    if (ticket.stage === "done" && ticket.workerThreadId !== null) {
      await releaseWorker(this.bb, ticket.workerThreadId, ticket.id);
    }
    await this.drainQueue();
  }

  onWorkerFailed(threadId: string, error: string | null): Promise<void> {
    return this.failWorker(threadId, error ?? TURN_FAILED_SUMMARY, NOTE_TURN_FAILED);
  }

  /** A deleted orchestrator is replaced on the next page load; a deleted worker fails its ticket. */
  async onThreadDeleted(threadId: string): Promise<void> {
    await this.orchestrator.onDeleted(threadId);
    await this.failWorker(threadId, WORKER_DELETED_SUMMARY, NOTE_WORKER_DELETED);
  }

  /**
   * Catches up on events missed while the plugin was not loaded (restart,
   * reload after a settings change): launches that never got a worker go
   * back to the queue, finished or broken workers settle, and the queue
   * drains. Without this, stuck tickets would hold worker slots forever.
   */
  async reconcile(): Promise<void> {
    await this.store.requeueUnstarted();
    const running = this.store
      .workingTickets()
      .flatMap((ticket) => (ticket.workerThreadId === null ? [] : [ticket.workerThreadId]));
    await Promise.all(running.map((threadId) => this.reconcileWorker(threadId)));
    await this.drainQueue();
  }

  /**
   * Settles a worker from its current snapshot, for events this supervisor
   * could not match: ones sent while the plugin was down, and ones sent
   * between spawn and `attachWorker`. A new thread is `pending` or
   * `starting` before its first turn, so `idle` means a turn has ended.
   * The store settles only working tickets, so a live event that already
   * settled the turn makes this a no-op.
   */
  private async reconcileWorker(threadId: string): Promise<void> {
    try {
      const thread = await this.bb.sdk.threads.get({ threadId });
      if (thread.deletedAt !== null) {
        await this.onThreadDeleted(threadId);
      } else if (thread.status === "idle") {
        await this.onWorkerIdle(threadId, await this.finalWords(threadId));
      } else if (thread.status === "error") {
        await this.onWorkerFailed(threadId, null);
      }
    } catch (cause) {
      if (isThreadGone(cause)) {
        // bb hides deleted threads from lookups, so a delete missed while
        // the plugin was down shows up only as this error.
        await this.onThreadDeleted(threadId);
        return;
      }
      // One unreadable worker must not stop the others from recovering.
      this.bb.log.warn(withFields("worker reconcile failed", { threadId, cause: String(cause) }));
    }
  }

  /** The worker's last message, so a missed turn end still shows the user what it said. */
  private async finalWords(threadId: string): Promise<string | null> {
    try {
      return (await this.bb.sdk.threads.output({ threadId })).output;
    } catch (cause) {
      // The stage still settles; only the summary falls back to a placeholder.
      this.bb.log.warn(
        withFields("worker output lookup failed", { threadId, cause: String(cause) }),
      );
      return null;
    }
  }

  private async failWorker(threadId: string, summary: string, note: string): Promise<void> {
    const failed = await this.store.failByWorker(threadId, summary);
    if (failed === undefined) {
      return;
    }
    await this.orchestrator.notify(failed, note);
    await this.drainQueue();
  }

  /** Spawns the worker for a ticket that already holds a slot. */
  private async launch(ticket: Ticket): Promise<void> {
    try {
      const environment = await environmentFor(this.bb, ticket);
      const thread = await this.bb.sdk.threads.spawn({
        projectId: ticket.projectId,
        environment,
        title: `${ticket.id}: ${ticket.title}`,
        prompt: workerBrief(ticket),
        visibility: "hidden",
        parentThreadId: this.store.orchestratorThreadId ?? undefined,
        // The plugin delivers its own short notices; bb's automatic parent
        // reports would duplicate them.
        parentNotifications: "off",
        pluginMetadata: { role: ROLE_WORKER, ticketId: ticket.id },
      });
      const attached = await this.store.attachWorker(ticket.id, thread.id);
      this.bb.log.info(
        withFields("worker launched", {
          ticketId: ticket.id,
          threadId: thread.id,
          projectId: ticket.projectId,
        }),
      );
      if (attached === undefined || attached.stage === "done") {
        // Closed while the spawn ran: nothing may keep working on it.
        await releaseWorker(this.bb, thread.id, ticket.id);
      } else {
        // Events sent before the worker id was recorded matched no ticket.
        await this.reconcileWorker(thread.id);
      }
    } catch (cause) {
      this.bb.log.error(
        withFields("worker launch failed", {
          ticketId: ticket.id,
          projectId: ticket.projectId,
          useWorktree: ticket.useWorktree,
          cause: String(cause),
        }),
      );
      const failed = await this.store.failLaunch(
        ticket.id,
        `Could not start the worker: ${String(cause)}`,
      );
      if (failed !== undefined) {
        await this.orchestrator.notify(failed, NOTE_LAUNCH_FAILED);
      }
    }
  }
}

export { Supervisor };
