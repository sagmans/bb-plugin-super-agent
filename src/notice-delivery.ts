/**
 * Session queue state and bounded-retry delivery helper used by `NoticeOutbox`
 * (`src/notice-outbox.ts`). Kept separate so notice scheduling and delivery
 * retries stay cleanly decoupled without oversized files.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { type RetryPolicy, withRetry } from "./backoff.ts";
import { isThreadGone } from "./bb-errors.ts";
import { withFields } from "./log.ts";
import type { TicketStore } from "./tickets.ts";
import { batchedNoticeText, type PendingNotice } from "./turn-notice.ts";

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

function clearQueueTimer(queue: SessionQueue): void {
  if (queue.timer !== null) {
    clearTimeout(queue.timer);
    queue.timer = null;
  }
}

interface NoticeDeliveryDeps {
  bb: BbPluginApi;
  store: TicketStore;
  retry: RetryPolicy;
  canDeliverAttempt: (threadId: string, epoch: number) => boolean;
}

async function deliverNoticeBatch(
  deps: NoticeDeliveryDeps,
  threadId: string,
  queued: readonly PendingNotice[],
  epoch: number,
): Promise<void> {
  // Read at delivery, not at the close: a ticket dispatched or resumed
  // meanwhile keeps the thread needed, and it must not be asked to leave.
  const sessionIdle = deps.store.openTicketsOwnedBy(threadId).length === 0;
  const batch = queued.filter((entry) => sessionIdle || !entry.onlyWhenIdle);
  if (batch.length === 0 || !deps.canDeliverAttempt(threadId, epoch)) {
    return;
  }
  const text = batchedNoticeText(batch, deps.store.noticeKey, sessionIdle);
  const fields = {
    ticketId: batch[0]?.ticket.id,
    ticketCount: batch.length,
    orchestrator: threadId,
    stage: batch[0]?.ticket.stage,
  };
  let attempts = 1;
  try {
    await withRetry(
      deps.retry,
      {
        // A deleted Super Agent thread has no use for a notice addressed to it.
        isPermanent: isThreadGone,
        onRetry: ({ attempt, delayMs, cause }) => {
          attempts = attempt + 1;
          deps.bb.log.warn(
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
        if (!deps.canDeliverAttempt(threadId, epoch)) {
          return;
        }
        await deps.bb.sdk.threads.send({
          threadId,
          mode: "queue-if-active",
          input: [{ type: "text", text, mentions: [] }],
        });
      },
    );
  } catch (cause) {
    // Ticket state is already persisted and visible in the Triage Inbox and ticket tools.
    deps.bb.log.error(
      withFields("notice delivery failed", { ...fields, attempts, cause: String(cause) }),
    );
  }
}

export { clearQueueTimer, createSessionQueue, deliverNoticeBatch, type SessionQueue };
