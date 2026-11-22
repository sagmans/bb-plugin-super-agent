/**
 * One actionable ticket card inside the Triage Inbox panel. Shows the
 * worker's question, summary, delivery, and tracker issue directly so the
 * user can answer, open the thread, retry, accept, or confirm-stop without
 * waking the orchestrator LLM just to echo structured state.
 */

import { Markdown, UrlLink } from "@get-bb/plugin-sdk/app";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { type ChangeEvent, type SubmitEvent, useCallback, useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { Icon } from "@/components/ui/icon.tsx";
import { Input } from "@/components/ui/input.tsx";
import { formatRelativeTime, isHttpUrl, OUTCOME_LABEL, STAGE_LABEL } from "@/lib/tickets.ts";
import {
  SIDEBAR_SECTION_HIDE_ICON,
  THREAD_ACTION_CLOSE_ICON,
  THREAD_ACTION_RETRY_ICON,
} from "../src/constants.ts";
import type { TicketView } from "../src/views.ts";

/** Semantic host-theme badge styles per ticket stage; text labels always accompany color. */
const STAGE_BADGE_CLASS: Record<TicketView["stage"], string> = {
  "needs-answer": "border-border bg-secondary text-foreground font-medium",
  failed: "border-destructive/40 bg-destructive/10 text-destructive font-medium",
  blocked: "border-destructive/40 bg-destructive/10 text-destructive font-medium",
  ready: "border-border bg-accent text-accent-foreground font-medium",
  working: "border-border bg-muted text-muted-foreground",
  queued: "border-border bg-muted text-muted-foreground",
  done: "border-border bg-muted text-muted-foreground",
};

/**
 * Bounds the host markdown inside the card. bb's chat tables "break out" to
 * the nearest horizontal clip ancestor and to the container query width; the
 * inbox scroller is the only such ancestor otherwise, so tables spilled past
 * the card. This wrapper is both, and a table wider than the card scrolls
 * here instead of overlapping the page.
 */
const SUMMARY_MARKDOWN_CLASS = "@container min-w-0 overflow-x-auto text-sm text-muted-foreground";
const OPEN_THREAD_ICON = "ExternalLink";
const SESSION_THREAD_ICON = "MessageSquare";

type InputChangeEvent = ChangeEvent<HTMLInputElement>;
type FormSubmitEvent = SubmitEvent<HTMLFormElement>;

interface TriageTicketCardProps {
  ticket: TicketView;
  onOpenThread: (threadId: string) => void;
  onOpenSession: (threadId: string) => void;
  onReply: (ticketId: string, text: string) => Promise<boolean>;
  onRetry: (ticketId: string) => Promise<boolean>;
  onClose: (ticketId: string, force?: boolean) => Promise<boolean>;
}

function replyPlaceholder(stage: TicketView["stage"]): string {
  if (stage === "done") {
    return "Resume this ticket with a follow-up…";
  }
  if (stage === "needs-answer") {
    return "Answer the worker directly…";
  }
  return "Send a follow-up to this worker…";
}

/** Inline answer / resume form that sends straight to the ticket's worker thread. */
function QuickReplyForm({
  ticket,
  onReply,
}: {
  ticket: TicketView;
  onReply: (ticketId: string, text: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);

  const handleChange = useCallback((event: InputChangeEvent) => {
    setDraft(event.target.value);
  }, []);

  const handleSubmit = useCallback(
    async (event: FormSubmitEvent) => {
      event.preventDefault();
      const text = draft.trim();
      if (text === "" || sending) {
        return;
      }
      setSending(true);
      const delivered = await onReply(ticket.id, text);
      setSending(false);
      if (delivered) {
        setDraft("");
      }
    },
    [draft, sending, onReply, ticket.id],
  );

  const replyLabel = `Reply to ${ticket.displayKey}`;
  return (
    <form className="flex items-center gap-2" onSubmit={handleSubmit}>
      <Input
        aria-label={replyLabel}
        type="text"
        value={draft}
        onChange={handleChange}
        placeholder={replyPlaceholder(ticket.stage)}
        disabled={sending}
        className="min-w-0 flex-1"
      />
      <Button type="submit" size="sm" variant="secondary" disabled={sending || draft.trim() === ""}>
        <span>{ticket.stage === "done" ? "Resume" : "Reply"}</span>
      </Button>
    </form>
  );
}

/** Delivery line: clickable `UrlLink` for HTTP(S) URLs, monospace reference for branches or paths. */
function DeliveryRow({ delivery }: { delivery: string }) {
  const trimmed = delivery.trim();
  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground">
      <span className="shrink-0 font-medium text-foreground">Delivery:</span>
      {isHttpUrl(trimmed) ? (
        <UrlLink href={trimmed} className="truncate underline underline-offset-2">
          {trimmed}
        </UrlLink>
      ) : (
        <code className="truncate rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
          {trimmed}
        </code>
      )}
    </div>
  );
}

/** Accept button for ready results, or two-step confirmed Stop for active/waiting tickets. */
function CloseOrStopControl({
  stage,
  busy,
  onClose,
}: {
  stage: TicketView["stage"];
  busy: boolean;
  onClose: () => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const startConfirm = useCallback(() => setConfirming(true), []);
  const cancelConfirm = useCallback(() => setConfirming(false), []);
  const confirmClose = useCallback(async () => {
    await onClose();
    setConfirming(false);
  }, [onClose]);

  if (stage === "done") {
    return null;
  }
  if (stage === "ready") {
    return (
      <Button size="sm" variant="default" disabled={busy} onClick={confirmClose}>
        <Icon name={THREAD_ACTION_CLOSE_ICON} className="size-3.5" />
        <span>Accept &amp; close</span>
      </Button>
    );
  }
  if (confirming) {
    return (
      <div className="flex items-center gap-1">
        <Button size="sm" variant="destructive" disabled={busy} onClick={confirmClose}>
          <span>Confirm stop</span>
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={cancelConfirm}>
          <span>Cancel</span>
        </Button>
      </div>
    );
  }
  return (
    <Button size="sm" variant="ghost" disabled={busy} onClick={startConfirm}>
      <Icon name={SIDEBAR_SECTION_HIDE_ICON} className="size-3.5" />
      <span>Stop</span>
    </Button>
  );
}

function CardActions({
  ticket,
  onOpenThread,
  onOpenSession,
  onRetry,
  onClose,
}: Omit<TriageTicketCardProps, "onReply">) {
  const [busy, setBusy] = useState(false);

  const handleOpen = useCallback(() => {
    if (ticket.workerThreadId !== null) {
      onOpenThread(ticket.workerThreadId);
    }
  }, [onOpenThread, ticket.workerThreadId]);

  const handleOpenSession = useCallback(() => {
    if (ticket.orchestratorThreadId !== null) {
      onOpenSession(ticket.orchestratorThreadId);
    }
  }, [onOpenSession, ticket.orchestratorThreadId]);

  const handleRetry = useCallback(async () => {
    setBusy(true);
    await onRetry(ticket.id);
    setBusy(false);
  }, [onRetry, ticket.id]);

  const handleClose = useCallback(async () => {
    setBusy(true);
    await onClose(ticket.id);
    setBusy(false);
  }, [onClose, ticket.id]);

  const handleCloseAnyway = useCallback(async () => {
    setBusy(true);
    await onClose(ticket.id, true);
    setBusy(false);
  }, [onClose, ticket.id]);

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {ticket.workerThreadId === null ? null : (
        <Button size="sm" variant="outline" onClick={handleOpen}>
          <Icon name={OPEN_THREAD_ICON} className="size-3.5" />
          <span>Open thread</span>
        </Button>
      )}
      {ticket.orchestratorThreadId === null ? null : (
        <Button size="sm" variant="ghost" onClick={handleOpenSession}>
          <Icon name={SESSION_THREAD_ICON} className="size-3.5" />
          <span>Super Agent thread</span>
        </Button>
      )}
      {ticket.canRetry ? (
        <Button size="sm" variant="secondary" disabled={busy} onClick={handleRetry}>
          <Icon name={THREAD_ACTION_RETRY_ICON} className="size-3.5" />
          <span>Try again</span>
        </Button>
      ) : null}
      <CloseOrStopControl stage={ticket.stage} busy={busy} onClose={handleClose} />
      {ticket.acceptHold === null ? null : (
        <Button size="sm" variant="ghost" disabled={busy} onClick={handleCloseAnyway}>
          <span>Close anyway</span>
        </Button>
      )}
    </div>
  );
}

function stageBadgeText(ticket: TicketView): string {
  if (ticket.stage === "done" && ticket.outcome !== null) {
    return OUTCOME_LABEL[ticket.outcome];
  }
  return STAGE_LABEL[ticket.stage];
}

/** Renders the Linear-primary ticket identity, muted internal `T-n`, and any extra issue chips. */
function TicketIdentityBadges({ ticket }: { ticket: TicketView }) {
  const linked = ticket.issues.length > 0;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span
        className={
          linked
            ? "rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs font-medium text-foreground"
            : "font-mono text-xs font-medium text-muted-foreground"
        }
      >
        {ticket.displayKey}
      </span>
      {linked ? <span className="font-mono text-xs text-muted-foreground">{ticket.id}</span> : null}
      {ticket.issues.length > 1
        ? ticket.issues.slice(1).map((issueId) => (
            <span
              key={issueId}
              className="rounded border border-border bg-muted/60 px-1.5 py-0.5 font-mono text-xs text-muted-foreground"
            >
              {issueId}
            </span>
          ))
        : null}
    </div>
  );
}

function TriageTicketCard({
  ticket,
  onOpenThread,
  onOpenSession,
  onReply,
  onRetry,
  onClose,
}: TriageTicketCardProps) {
  const showReply = ticket.stage !== "working" && ticket.stage !== "queued";
  return (
    <article className="flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <TicketIdentityBadges ticket={ticket} />
          <span
            className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs ${STAGE_BADGE_CLASS[ticket.stage]}`}
          >
            {stageBadgeText(ticket)}
          </span>
          <span className="truncate text-xs text-muted-foreground">{ticket.projectName}</span>
        </div>
        <span className="shrink-0 text-xs text-muted-foreground">
          {formatRelativeTime(ticket.updatedAt)}
        </span>
      </div>
      <h3 className="text-sm font-medium text-foreground">{ticket.title}</h3>
      {ticket.question === null ? null : (
        <div className="rounded-md border border-border bg-secondary/50 px-3 py-2 text-sm text-foreground">
          <span className="mb-1 block text-xs font-medium text-muted-foreground">
            Worker question
          </span>
          <p className="whitespace-pre-wrap">{ticket.question}</p>
        </div>
      )}
      {ticket.acceptHold === null ? null : (
        <div className="rounded-md border border-border bg-secondary/50 px-3 py-2 text-sm text-foreground">
          <span className="mb-1 block text-xs font-medium text-muted-foreground">
            Not closed yet
          </span>
          <p className="whitespace-pre-wrap">{ticket.acceptHold}</p>
        </div>
      )}
      {ticket.summary === null ? null : (
        <div className={SUMMARY_MARKDOWN_CLASS}>
          <Markdown content={ticket.summary} />
        </div>
      )}
      {ticket.delivery === null ? null : <DeliveryRow delivery={ticket.delivery} />}
      {showReply ? <QuickReplyForm ticket={ticket} onReply={onReply} /> : null}
      <CardActions
        ticket={ticket}
        onOpenThread={onOpenThread}
        onOpenSession={onOpenSession}
        onRetry={onRetry}
        onClose={onClose}
      />
    </article>
  );
}

export { TriageTicketCard };
