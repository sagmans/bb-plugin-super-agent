/**
 * Coalescing outbox for orchestrator notices.
 *
 * Without coalescing, 20 workers finishing together queue 20 sequential LLM
 * turns on the single orchestrator chat, blocking the user's own prompt and
 * filling context with repeated framing. In `batched` mode (the default), a
 * notice arriving while the orchestrator is idle and outside a burst window
 * delivers immediately (zero latency for single tasks), while rapid bursts
 * and updates arriving during an active orchestrator turn coalesce per ticket
 * into one digest message. In `inbox-only` mode, notices stay silent so the
 * Triage Inbox panel owns reporting with zero router token spend.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { type RetryPolicy, withRetry } from "./backoff.ts";
import { isThreadGone } from "./bb-errors.ts";
import type { NOTICE_MODES } from "./constants.ts";
import { withFields } from "./log.ts";
import type { Ticket } from "./ticket-model.ts";
import type { TicketStore } from "./tickets.ts";
import { batchedNoticeText, type PendingNotice } from "./turn-notice.ts";

/** Delivery policy chosen in plugin settings. */
type NoticeMode = (typeof NOTICE_MODES)[number];

/** Configuration supplied by the orchestrator when building its outbox. */
interface NoticeOutboxOptions {
  retry: RetryPolicy;
  coalesceMs: number;
  mode: () => NoticeMode;
}

/** Lifecycle state of the outbox so Biome and callers see valid transitions explicitly. */
type OutboxLifecycle = "idle" | "sending" | "disposed";

class NoticeOutbox {
  private readonly bb: BbPluginApi;
  private readonly store: TicketStore;
  private readonly retry: RetryPolicy;
  private readonly coalesceMs: number;
  private readonly mode: () => NoticeMode;
  /** Latest unsent update per ticket id; newer updates replace stale ones. */
  private readonly pending = new Map<string, PendingNotice>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lifecycle: OutboxLifecycle = "idle";
  private orchestratorState: "idle" | "active" = "idle";
  private lastSentAt = 0;

  constructor(bb: BbPluginApi, store: TicketStore, options: NoticeOutboxOptions) {
    this.bb = bb;
    this.store = store;
    this.retry = options.retry;
    this.coalesceMs = options.coalesceMs;
    this.mode = options.mode;
  }

  /** Tracks whether the orchestrator currently runs a turn, so bursts wait for it to finish. */
  setOrchestratorActive(active: boolean): void {
    this.orchestratorState = active ? "active" : "idle";
    if (!active && this.pending.size > 0 && this.lifecycle === "idle") {
      this.scheduleOrFlush();
    }
  }

  /** Drops any pending flush timer when bb unloads or reloads the plugin. */
  dispose(): void {
    this.lifecycle = "disposed";
    this.clearTimer();
    this.pending.clear();
  }

  /**
   * Queues a ticket notice according to the configured notice mode.
   * Leading-edge sends await completion directly so single-ticket journeys
   * see immediate delivery; buffered bursts return at once and flush as one
   * digest once the burst window or active turn ends.
   */
  async enqueue(ticket: Ticket, note: string | null): Promise<void> {
    if (this.lifecycle === "disposed") {
      return;
    }
    const mode = this.mode();
    if (mode === "inbox-only") {
      return;
    }
    if (this.store.orchestratorThreadId === null) {
      this.bb.log.warn(
        withFields("notice skipped: no orchestrator", { ticketId: ticket.id, stage: ticket.stage }),
      );
      return;
    }
    if (mode === "immediate") {
      await this.deliverBatch([{ ticket, note }]);
      return;
    }
    this.pending.set(ticket.id, { ticket, note });
    if (this.shouldDeliverImmediately()) {
      await this.flush();
      return;
    }
    this.scheduleFlush();
  }

  private shouldDeliverImmediately(): boolean {
    if (this.lifecycle !== "idle" || this.orchestratorState === "active" || this.timer !== null) {
      return false;
    }
    if (this.coalesceMs <= 0 || this.lastSentAt === 0) {
      return true;
    }
    return Date.now() - this.lastSentAt >= this.coalesceMs;
  }

  private scheduleOrFlush(): void {
    const remaining = this.remainingWindowMs();
    if (remaining <= 0) {
      this.flush().catch((cause: unknown) => {
        this.bb.log.error(withFields("notice flush failed", { cause: String(cause) }));
      });
      return;
    }
    this.scheduleFlush(remaining);
  }

  private remainingWindowMs(): number {
    if (this.coalesceMs <= 0 || this.lastSentAt === 0) {
      return 0;
    }
    return Math.max(0, this.coalesceMs - (Date.now() - this.lastSentAt));
  }

  private scheduleFlush(delayMs = Math.max(1, this.remainingWindowMs() || this.coalesceMs)): void {
    if (
      this.lifecycle === "disposed" ||
      this.orchestratorState === "active" ||
      this.timer !== null
    ) {
      return;
    }
    const timer = setTimeout(() => {
      this.timer = null;
      this.flush().catch((cause: unknown) => {
        this.bb.log.error(withFields("coalesced notice flush failed", { cause: String(cause) }));
      });
    }, delayMs);
    // Never keep the server process alive solely for a coalescing timer.
    timer.unref();
    this.timer = timer;
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Drains all buffered updates into one batched notice, re-checking if more arrived mid-send. */
  private async flush(): Promise<void> {
    if (this.lifecycle !== "idle" || this.pending.size === 0) {
      return;
    }
    this.clearTimer();
    const batch = [...this.pending.values()];
    this.pending.clear();
    this.lifecycle = "sending";
    try {
      await this.deliverBatch(batch);
    } finally {
      if (this.lifecycle === "sending") {
        this.lifecycle = "idle";
      }
      this.lastSentAt = Date.now();
    }
    if (this.lifecycle === "idle" && this.pending.size > 0 && this.orchestratorState === "idle") {
      this.scheduleFlush();
    }
  }

  private async deliverBatch(batch: readonly PendingNotice[]): Promise<void> {
    const orchestrator = this.store.orchestratorThreadId;
    if (orchestrator === null || batch.length === 0) {
      return;
    }
    const text = batchedNoticeText(batch, this.store.noticeKey);
    const ticketIds = batch.map((entry) => entry.ticket.id);
    const fields = {
      ticketId: ticketIds[0],
      ticketCount: ticketIds.length,
      orchestrator,
      stage: batch[0]?.ticket.stage,
    };
    let attempts = 1;
    try {
      await withRetry(
        this.retry,
        {
          // A replaced orchestrator has no use for a notice addressed to the deleted one.
          isPermanent: isThreadGone,
          onRetry: ({ attempt, delayMs, cause }) => {
            attempts = attempt + 1;
            this.bb.log.warn(
              withFields("notice delivery failed; trying again", {
                ...fields,
                attempt,
                delayMs,
                cause: String(cause),
              }),
            );
          },
        },
        () =>
          this.bb.sdk.threads.send({
            threadId: orchestrator,
            mode: "queue-if-active",
            input: [{ type: "text", text, mentions: [] }],
          }),
      );
    } catch (cause) {
      // Ticket state is already persisted and visible in the Triage Inbox and ticket tools.
      this.bb.log.error(
        withFields("notice delivery failed", { ...fields, attempts, cause: String(cause) }),
      );
    }
  }
}

export { type NoticeMode, NoticeOutbox };
