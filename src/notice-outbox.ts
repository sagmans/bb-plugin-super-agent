/**
 * Per-session coalescing outbox for Super Agent notices.
 *
 * Each Super Agent thread owns its own outbox so bursts from unrelated tasks
 * never mix or block one another. In `batched` mode (the default), a notice
 * arriving while the target session is idle and outside a burst window
 * delivers immediately, while rapid bursts and updates during an active turn
 * coalesce per ticket into one digest. Archived or deleted sessions never
 * receive notices: ticket state stays persisted in the Triage Inbox.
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
  /** True when a session can accept notices (active or in-flight, and not mid-archive). */
  isSessionDeliverable: (threadId: string) => boolean;
}

/** Per-session delivery state so concurrent Super Agent threads coalesce independently. */
interface SessionQueue {
  /** Latest unsent update per ticket id; newer updates replace stale ones. */
  pending: Map<string, PendingNotice>;
  timer: ReturnType<typeof setTimeout> | null;
  sending: boolean;
  active: boolean;
  lastSentAt: number;
}

function createSessionQueue(): SessionQueue {
  return {
    pending: new Map(),
    timer: null,
    sending: false,
    active: false,
    lastSentAt: 0,
  };
}

/** Lifecycle state of the outbox so Biome and callers see open vs disposed transitions explicitly. */
type OutboxLifecycle = "open" | "disposed";

function clearQueueTimer(queue: SessionQueue): void {
  if (queue.timer !== null) {
    clearTimeout(queue.timer);
    queue.timer = null;
  }
}

class NoticeOutbox {
  private readonly bb: BbPluginApi;
  private readonly store: TicketStore;
  private readonly retry: RetryPolicy;
  private readonly coalesceMs: number;
  private readonly mode: () => NoticeMode;
  private readonly isSessionDeliverable: (threadId: string) => boolean;
  private readonly queues = new Map<string, SessionQueue>();
  /** Monotonic per-thread cancellation epoch bumped on `clearThread` so pre-archive retries die cleanly. */
  private readonly epochs = new Map<string, number>();
  private lifecycle: OutboxLifecycle = "open";

  constructor(bb: BbPluginApi, store: TicketStore, options: NoticeOutboxOptions) {
    this.bb = bb;
    this.store = store;
    this.retry = options.retry;
    this.coalesceMs = options.coalesceMs;
    this.mode = options.mode;
    this.isSessionDeliverable = options.isSessionDeliverable;
  }

  /** Tracks whether a specific Super Agent thread currently runs a turn, so its bursts wait. */
  setOrchestratorActive(threadId: string, active: boolean): void {
    if (this.isDisposed() || !(active || this.queues.has(threadId))) {
      return;
    }
    const queue = this.queueFor(threadId);
    queue.active = active;
    if (!active && queue.pending.size > 0 && !queue.sending) {
      this.scheduleOrFlush(threadId, queue);
    }
  }

  /** Drops buffered notices, timers, and any sleeping pre-archive retry for a session. */
  clearThread(threadId: string): void {
    this.epochs.set(threadId, this.epochOf(threadId) + 1);
    const queue = this.queues.get(threadId);
    if (queue === undefined) {
      return;
    }
    clearQueueTimer(queue);
    queue.pending.clear();
    this.queues.delete(threadId);
  }

  /** Drops every pending flush timer when bb unloads or reloads the plugin. */
  dispose(): void {
    this.lifecycle = "disposed";
    for (const queue of this.queues.values()) {
      clearQueueTimer(queue);
      queue.pending.clear();
    }
    this.queues.clear();
    this.epochs.clear();
  }

  /**
   * Queues a ticket notice to the ticket's originating Super Agent session
   * (falling back only to a migrated legacy session for untagged tickets).
   * Leading-edge sends await completion directly; bursts flush as one digest.
   */
  enqueue(ticket: Ticket, note: string | null): Promise<void> {
    return this.queueNotice({ ticket, note, onlyWhenIdle: false });
  }

  /**
   * Queues a notice that is sent only when the owning session has no open
   * ticket at delivery (see `PendingNotice.onlyWhenIdle`); it is how the
   * user's own close, otherwise silent, asks the thread whether it is done.
   */
  enqueueIfIdle(ticket: Ticket, note: string): Promise<void> {
    return this.queueNotice({ ticket, note, onlyWhenIdle: true });
  }

  private async queueNotice(entry: PendingNotice): Promise<void> {
    const { ticket } = entry;
    if (this.isDisposed()) {
      return;
    }
    const mode = this.mode();
    if (mode === "inbox-only") {
      return;
    }
    const target = this.resolveTargetThread(ticket);
    if (target === null) {
      return;
    }
    if (mode === "immediate") {
      await this.deliverBatch(target, [entry], this.epochOf(target));
      return;
    }
    const queue = this.queueFor(target);
    // One entry per ticket, the newest state wins. A waiting notice that
    // must be sent (a result, a question) stays one: the user's close of
    // that ticket must not turn it into a request that can be dropped.
    const waiting = queue.pending.get(ticket.id);
    queue.pending.set(ticket.id, {
      ...entry,
      onlyWhenIdle: entry.onlyWhenIdle && (waiting?.onlyWhenIdle ?? true),
    });
    if (this.shouldDeliverImmediately(queue)) {
      await this.flush(target, queue);
      return;
    }
    this.scheduleFlush(target, queue);
  }

  /** Resolves the deliverable session that owns `ticket`, refusing cross-posting or waking archived chats. */
  private resolveTargetThread(ticket: Ticket): string | null {
    const candidate = this.store.ownerThreadId(ticket);
    if (candidate === null) {
      this.bb.log.warn(
        withFields("notice skipped: no owning orchestrator session", {
          ticketId: ticket.id,
          stage: ticket.stage,
        }),
      );
      return null;
    }
    if (!this.isSessionDeliverable(candidate)) {
      this.bb.log.info(
        withFields("notice skipped: target session archived or gone", {
          ticketId: ticket.id,
          orchestrator: candidate,
          stage: ticket.stage,
        }),
      );
      return null;
    }
    return candidate;
  }

  private epochOf(threadId: string): number {
    return this.epochs.get(threadId) ?? 0;
  }

  private queueFor(threadId: string): SessionQueue {
    let queue = this.queues.get(threadId);
    if (queue === undefined) {
      queue = createSessionQueue();
      this.queues.set(threadId, queue);
    }
    return queue;
  }

  private shouldDeliverImmediately(queue: SessionQueue): boolean {
    if (this.isDisposed() || queue.sending || queue.active || queue.timer !== null) {
      return false;
    }
    if (this.coalesceMs <= 0 || queue.lastSentAt === 0) {
      return true;
    }
    return Date.now() - queue.lastSentAt >= this.coalesceMs;
  }

  private scheduleOrFlush(threadId: string, queue: SessionQueue): void {
    const remaining = this.remainingWindowMs(queue);
    if (remaining <= 0) {
      this.flush(threadId, queue).catch((cause: unknown) => {
        this.bb.log.error(withFields("notice flush failed", { threadId, cause: String(cause) }));
      });
      return;
    }
    this.scheduleFlush(threadId, queue, remaining);
  }

  private remainingWindowMs(queue: SessionQueue): number {
    if (this.coalesceMs <= 0 || queue.lastSentAt === 0) {
      return 0;
    }
    return Math.max(0, this.coalesceMs - (Date.now() - queue.lastSentAt));
  }

  private scheduleFlush(
    threadId: string,
    queue: SessionQueue,
    delayMs = Math.max(1, this.remainingWindowMs(queue) || this.coalesceMs),
  ): void {
    if (this.isDisposed() || queue.active || queue.timer !== null) {
      return;
    }
    const timer = setTimeout(() => {
      queue.timer = null;
      this.flush(threadId, queue).catch((cause: unknown) => {
        this.bb.log.error(
          withFields("coalesced notice flush failed", { threadId, cause: String(cause) }),
        );
      });
    }, delayMs);
    // Never keep the server process alive solely for a coalescing timer.
    timer.unref();
    queue.timer = timer;
  }

  /** Reads lifecycle through a helper so TypeScript does not carry stale narrowing across `await`. */
  private isDisposed(): boolean {
    return this.lifecycle === "disposed";
  }

  /** Drains one session's buffered updates into a single digest, re-checking if more arrived mid-send. */
  private async flush(threadId: string, queue: SessionQueue): Promise<void> {
    if (this.isDisposed() || queue.sending || queue.pending.size === 0) {
      return;
    }
    clearQueueTimer(queue);
    const epoch = this.epochOf(threadId);
    const batch = [...queue.pending.values()];
    queue.pending.clear();
    queue.sending = true;
    try {
      await this.deliverBatch(threadId, batch, epoch);
    } finally {
      queue.sending = false;
      if (this.queues.get(threadId) === queue) {
        queue.lastSentAt = Date.now();
      }
    }
    if (
      !this.isDisposed() &&
      this.queues.get(threadId) === queue &&
      queue.pending.size > 0 &&
      !queue.active
    ) {
      this.scheduleFlush(threadId, queue);
    }
  }

  private canDeliverAttempt(threadId: string, epoch: number): boolean {
    return (
      !this.isDisposed() && this.epochOf(threadId) === epoch && this.isSessionDeliverable(threadId)
    );
  }

  private async deliverBatch(
    threadId: string,
    queued: readonly PendingNotice[],
    epoch: number,
  ): Promise<void> {
    // Read at delivery, not at the close: a ticket dispatched or resumed
    // meanwhile keeps the thread needed, and it must not be asked to leave.
    const sessionIdle = this.store.openTicketsOwnedBy(threadId).length === 0;
    const batch = queued.filter((entry) => sessionIdle || !entry.onlyWhenIdle);
    if (batch.length === 0 || !this.canDeliverAttempt(threadId, epoch)) {
      return;
    }
    const text = batchedNoticeText(batch, this.store.noticeKey, sessionIdle);
    const fields = {
      ticketId: batch[0]?.ticket.id,
      ticketCount: batch.length,
      orchestrator: threadId,
      stage: batch[0]?.ticket.stage,
    };
    let attempts = 1;
    try {
      await withRetry(
        this.retry,
        {
          // A deleted Super Agent thread has no use for a notice addressed to it.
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
        async () => {
          // Re-check epoch and session state so archive/dispose or post-unarchive retries never leak.
          if (!this.canDeliverAttempt(threadId, epoch)) {
            return;
          }
          await this.bb.sdk.threads.send({
            threadId,
            mode: "queue-if-active",
            input: [{ type: "text", text, mentions: [] }],
          });
        },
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
