/**
 * Compact Super Agent sidebar footer: one button to open the chat, one to
 * open the full Triage Inbox panel, at most `SIDEBAR_MAX_NEEDS_YOU` urgent
 * tickets (with an overflow link to the Inbox), and one quiet summary line
 * for in-flight workers.
 */

import {
  type ExperimentalSidebarFooterDisclosureProps,
  useBbNavigate,
  useRpc,
} from "@get-bb/plugin-sdk/app";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useCallback, useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { Icon } from "@/components/ui/icon.tsx";
import {
  clearActionError,
  messageOf,
  reportActionError,
  useActionError,
} from "@/lib/action-errors.ts";
import {
  forgetSectionHidden,
  isSectionHidden,
  rememberSectionHidden,
} from "@/lib/section-visibility.ts";
import {
  acceptLabel,
  compareByUrgency,
  retryLabel,
  STAGE_LABEL,
  stopLabel,
  useTicketActions,
  useTickets,
} from "@/lib/tickets.ts";
import {
  INBOX_PANEL_PATH,
  ORCHESTRATOR_TITLE,
  SIDEBAR_MAX_NEEDS_YOU,
  SIDEBAR_SECTION_HIDE_ICON,
  SIDEBAR_SECTION_ICON,
  SIDEBAR_SECTION_KEEP_ICON,
  THREAD_ACTION_CLOSE_ICON,
  THREAD_ACTION_RETRY_ICON,
} from "../src/constants.ts";
import type { rpcContract } from "../src/rpc.ts";
import type { TicketView } from "../src/views.ts";

const INBOX_ICON = "ExternalLink";

/** Accept button for ready results, or inline two-click stop confirmation for other tickets. */
function SidebarCloseControl({
  ticket,
  onClose,
}: {
  ticket: TicketView;
  onClose: (ticketId: string) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const startConfirm = useCallback(() => setConfirming(true), []);
  const handleClose = useCallback(() => {
    setConfirming(false);
    onClose(ticket.id);
  }, [onClose, ticket.id]);

  if (ticket.stage === "ready") {
    return (
      <Button
        size="icon"
        variant="ghost"
        className="size-7 shrink-0"
        aria-label={acceptLabel(ticket.displayKey)}
        onClick={handleClose}
      >
        <Icon name={THREAD_ACTION_CLOSE_ICON} className="size-3.5" />
      </Button>
    );
  }
  if (confirming) {
    return (
      <Button
        size="sm"
        variant="destructive"
        className="h-7 shrink-0 px-2 text-xs"
        onClick={handleClose}
      >
        <span>Stop?</span>
      </Button>
    );
  }
  return (
    <Button
      size="icon"
      variant="ghost"
      className="size-7 shrink-0"
      aria-label={stopLabel(ticket.displayKey)}
      onClick={startConfirm}
    >
      <Icon name={SIDEBAR_SECTION_HIDE_ICON} className="size-3.5" />
    </Button>
  );
}

/** One compact Needs-you row inside the sidebar footer. */
function NeedsYouRow({
  ticket,
  onOpen,
  onRetry,
  onClose,
}: {
  ticket: TicketView;
  onOpen: (ticket: TicketView) => void;
  onRetry: (ticketId: string) => void;
  onClose: (ticketId: string) => void;
}) {
  const handleOpen = useCallback(() => onOpen(ticket), [onOpen, ticket]);
  const handleRetry = useCallback(() => onRetry(ticket.id), [onRetry, ticket.id]);

  return (
    <li className="flex items-center gap-1">
      <button
        type="button"
        className="flex min-w-0 flex-1 flex-col rounded-md px-1.5 py-1 text-left hover:bg-state-hover disabled:hover:bg-transparent"
        disabled={ticket.workerThreadId === null}
        title={ticket.question ?? ticket.summary ?? ticket.title}
        onClick={handleOpen}
      >
        <span className="truncate text-sm">
          <span className="font-mono text-xs text-muted-foreground">{ticket.displayKey}</span>
          {` ${ticket.title}`}
        </span>
        <span className="flex min-w-0 gap-1 text-xs text-muted-foreground">
          <span className="truncate">
            {STAGE_LABEL[ticket.stage]} · {ticket.projectName}
          </span>
          {ticket.issues.length === 0 ? null : <span className="shrink-0">· {ticket.id}</span>}
        </span>
      </button>
      {ticket.canRetry ? (
        <Button
          size="icon"
          variant="ghost"
          className="size-7 shrink-0"
          aria-label={retryLabel(ticket.displayKey)}
          onClick={handleRetry}
        >
          <Icon name={THREAD_ACTION_RETRY_ICON} className="size-3.5" />
        </Button>
      ) : null}
      <SidebarCloseControl ticket={ticket} onClose={onClose} />
    </li>
  );
}

function inFlightSummary(tickets: readonly TicketView[]): string {
  const working = tickets.filter((ticket) => ticket.stage === "working").length;
  const queued = tickets.filter((ticket) => ticket.stage === "queued").length;
  if (working === 0 && queued === 0) {
    return "No ticket is at work.";
  }
  return queued === 0 ? `${working} working` : `${working} working · ${queued} queued`;
}

function VisibilityButtons({ dismiss }: { dismiss: () => void }) {
  const [hidden, setHidden] = useState(isSectionHidden);
  const keep = useCallback(() => {
    forgetSectionHidden();
    setHidden(false);
  }, []);
  const hide = useCallback(() => {
    rememberSectionHidden();
    dismiss();
  }, [dismiss]);
  return (
    <div className="contents">
      {hidden ? (
        <Button
          size="icon"
          variant="ghost"
          className="size-7 shrink-0"
          aria-label="Open this section at start"
          onClick={keep}
        >
          <Icon name={SIDEBAR_SECTION_KEEP_ICON} className="size-3.5" />
        </Button>
      ) : null}
      <Button
        size="icon"
        variant="ghost"
        className="size-7 shrink-0"
        aria-label="Hide this section"
        onClick={hide}
      >
        <Icon name={SIDEBAR_SECTION_HIDE_ICON} className="size-3.5" />
      </Button>
    </div>
  );
}

function NeedsYouList({
  needsYou,
  onOpenWorker,
  onOpenInbox,
  onRetry,
  onClose,
}: {
  needsYou: readonly TicketView[];
  onOpenWorker: (ticket: TicketView) => void;
  onOpenInbox: () => void;
  onRetry: (ticketId: string) => void;
  onClose: (ticketId: string) => void;
}) {
  if (needsYou.length === 0) {
    return null;
  }
  const shown = needsYou.slice(0, SIDEBAR_MAX_NEEDS_YOU);
  const overflow = needsYou.length - shown.length;
  return (
    <div>
      <h2 className="px-1.5 text-xs font-medium text-muted-foreground">
        Needs you ({needsYou.length})
      </h2>
      <ul className="mt-1 flex flex-col">
        {shown.map((ticket) => (
          <NeedsYouRow
            key={ticket.id}
            ticket={ticket}
            onOpen={onOpenWorker}
            onRetry={onRetry}
            onClose={onClose}
          />
        ))}
      </ul>
      {overflow <= 0 ? null : (
        <button
          type="button"
          onClick={onOpenInbox}
          className="mt-1 px-1.5 text-xs font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
        >
          +{overflow} more in Inbox
        </button>
      )}
    </div>
  );
}

function SuperAgentSection({ dismiss }: ExperimentalSidebarFooterDisclosureProps) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const { tickets, error: loadError } = useTickets();
  const actionError = useActionError();
  const { close, retry } = useTicketActions();
  const needsYou = (tickets?.filter((ticket) => ticket.needsPerson) ?? []).sort(compareByUrgency);
  const error = actionError ?? loadError;

  const openChat = useCallback(() => {
    rpc.call("ensure_orchestrator").then(
      (result) => {
        clearActionError();
        navigate.toThread(result.threadId);
      },
      (cause: unknown) => reportActionError(`Could not open the chat: ${messageOf(cause)}`),
    );
  }, [rpc, navigate]);
  const openInbox = useCallback(() => navigate.toPluginPanel(INBOX_PANEL_PATH), [navigate]);
  const openWorker = useCallback(
    (ticket: TicketView) => {
      if (ticket.workerThreadId !== null) {
        navigate.toThread(ticket.workerThreadId);
      }
    },
    [navigate],
  );

  return (
    <div className="flex flex-col gap-2 border-t border-border p-2">
      <div className="flex items-center gap-1">
        <Button variant="secondary" className="h-8 min-w-0 flex-1 justify-start" onClick={openChat}>
          <Icon name={SIDEBAR_SECTION_ICON} className="size-4" />
          <span className="truncate">{ORCHESTRATOR_TITLE}</span>
        </Button>
        <Button
          size="icon"
          variant="ghost"
          className="size-7 shrink-0"
          aria-label="Open Triage Inbox"
          onClick={openInbox}
        >
          <Icon name={INBOX_ICON} className="size-3.5" />
        </Button>
        <VisibilityButtons dismiss={dismiss} />
      </div>
      {error === null ? null : (
        <p role="alert" className="px-1.5 text-xs text-destructive">
          {error}
        </p>
      )}
      <NeedsYouList
        needsYou={needsYou}
        onOpenWorker={openWorker}
        onOpenInbox={openInbox}
        onRetry={retry}
        onClose={close}
      />
      <p className="px-1.5 text-xs text-muted-foreground">
        {tickets === null ? "Loading the tickets…" : inFlightSummary(tickets)}
      </p>
    </div>
  );
}

export { SuperAgentSection };
