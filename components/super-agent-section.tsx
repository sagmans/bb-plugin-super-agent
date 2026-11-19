/**
 * The Super Agent's own place in the sidebar: one row that opens its
 * chat, and under it only the tickets that wait on the user. Workers are
 * regular threads in bb's thread list, so tickets that need nothing take
 * one summary line here, as the dsh-superagent panel rule asks.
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
  closeLabel,
  retryLabel,
  STAGE_LABEL,
  useTicketActions,
  useTickets,
} from "@/lib/tickets.ts";
import {
  ORCHESTRATOR_TITLE,
  SIDEBAR_SECTION_HIDE_ICON,
  SIDEBAR_SECTION_ICON,
  SIDEBAR_SECTION_KEEP_ICON,
  THREAD_ACTION_CLOSE_ICON,
  THREAD_ACTION_RETRY_ICON,
} from "../src/constants.ts";
import type { rpcContract, TicketView } from "../src/rpc.ts";

/**
 * A ticket that waits on the user. Its row opens the worker thread, where
 * the work and the same two buttons are. The buttons are here too,
 * because a ticket whose worker never started has no thread to open.
 */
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
  const handleClose = useCallback(() => onClose(ticket.id), [onClose, ticket.id]);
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
          <span className="font-mono text-xs text-muted-foreground">{ticket.id}</span>
          {/* The space is in a template: with a quoted space after the id, the push hook's complexity check counted the rest of the file into this function. Run it before a change here. */}
          {` ${ticket.title}`}
        </span>
        <span className="flex min-w-0 gap-1 text-xs text-muted-foreground">
          <span className="truncate">
            {STAGE_LABEL[ticket.stage]} · {ticket.projectName}
          </span>
          {/* The issue keeps its width: in one cut line a long project name hid it (seen in real bb). */}
          {ticket.issue === null ? null : <span className="shrink-0">· {ticket.issue}</span>}
        </span>
      </button>
      {ticket.canRetry ? (
        <Button
          size="icon"
          variant="ghost"
          className="size-7 shrink-0"
          aria-label={retryLabel(ticket.id)}
          onClick={handleRetry}
        >
          <Icon name={THREAD_ACTION_RETRY_ICON} className="size-3.5" />
        </Button>
      ) : null}
      <Button
        size="icon"
        variant="ghost"
        className="size-7 shrink-0"
        aria-label={closeLabel(ticket.id)}
        onClick={handleClose}
      >
        <Icon name={THREAD_ACTION_CLOSE_ICON} className="size-3.5" />
      </Button>
    </li>
  );
}

/** One line for the tickets that need nothing from the user. */
function inFlightSummary(tickets: readonly TicketView[]): string {
  const working = tickets.filter((ticket) => ticket.stage === "working").length;
  const queued = tickets.filter((ticket) => ticket.stage === "queued").length;
  if (working === 0 && queued === 0) {
    return "No ticket is at work.";
  }
  return queued === 0 ? `${working} working` : `${working} working · ${queued} queued`;
}

/**
 * The two buttons that decide whether the section opens when bb loads.
 * Hide closes it for the next loads too; bb's own footer button closes
 * it only until the next load. A hidden section still opens on request
 * and for a failure, and only then shows the button that undoes Hide.
 */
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
  // An element that takes no box of its own, not a fragment: with a
  // fragment here, the push hook's complexity check counted the rest of
  // the file into this function. Run it before a change here.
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
/**
 * The section that bb shows above its sidebar footer. bb owns when it is
 * open and passes `dismiss` to close it; the section only reads the
 * shared ticket list and the last failed action.
 */
function SuperAgentSection({ dismiss }: ExperimentalSidebarFooterDisclosureProps) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const { tickets, error: loadError } = useTickets();
  const actionError = useActionError();
  const { close, retry } = useTicketActions();
  const needsYou = tickets?.filter((ticket) => ticket.needsPerson) ?? [];
  const error = actionError ?? loadError;
  // The server makes the thread on the first open, and again when the
  // user deleted it, so this row always leads somewhere.
  const openChat = useCallback(() => {
    rpc.call("ensure_orchestrator").then(
      (result) => {
        clearActionError();
        navigate.toThread(result.threadId);
      },
      (cause: unknown) => reportActionError(`Could not open the chat: ${messageOf(cause)}`),
    );
  }, [rpc, navigate]);
  const openWorker = useCallback(
    (ticket: TicketView) => {
      if (ticket.workerThreadId !== null) {
        navigate.toThread(ticket.workerThreadId);
      }
    },
    [navigate],
  );
  return (
    <section
      aria-label={ORCHESTRATOR_TITLE}
      className="flex flex-col gap-2 border-t border-border p-2"
    >
      <div className="flex items-center gap-1">
        <Button variant="secondary" className="h-8 min-w-0 flex-1 justify-start" onClick={openChat}>
          <Icon name={SIDEBAR_SECTION_ICON} className="size-4" />
          <span className="truncate">{ORCHESTRATOR_TITLE}</span>
        </Button>
        <VisibilityButtons dismiss={dismiss} />
      </div>
      {error === null ? null : (
        <p role="alert" className="px-1.5 text-xs text-destructive">
          {error}
        </p>
      )}
      {needsYou.length === 0 ? null : (
        <div>
          <h2 className="px-1.5 text-xs font-medium text-muted-foreground">
            Needs you ({needsYou.length})
          </h2>
          <ul className="mt-1 flex max-h-48 flex-col overflow-y-auto">
            {needsYou.map((ticket) => (
              <NeedsYouRow
                key={ticket.id}
                ticket={ticket}
                onOpen={openWorker}
                onRetry={retry}
                onClose={close}
              />
            ))}
          </ul>
        </div>
      )}
      <p className="px-1.5 text-xs text-muted-foreground">
        {tickets === null ? "Loading the tickets…" : inFlightSummary(tickets)}
      </p>
    </section>
  );
}

export { SuperAgentSection };
