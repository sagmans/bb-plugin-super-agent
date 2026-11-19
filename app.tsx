/**
 * Super Agent page: one chat with the orchestrator, and beside it only the
 * tickets that need the user. Following the dsh-superagent panel rule, a
 * healthy state takes no space: working tickets collapse to one line each.
 */

import {
  definePluginApp,
  type ExperimentalBadge,
  ThreadChat,
  useBbNavigate,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { Icon } from "@/components/ui/icon.tsx";
import {
  NAV_PANEL_ICON,
  NAV_PANEL_ID,
  NAV_PANEL_PATH,
  ORCHESTRATOR_TITLE,
  TICKETS_CHANGED_CHANNEL,
} from "./src/constants.ts";
import type { rpcContract, TicketView } from "./src/rpc.ts";

/** Short, plain stage names; the page never shows internal stage ids. */
const STAGE_LABEL: Record<TicketView["stage"], string> = {
  queued: "Queued",
  working: "Working",
  "needs-answer": "Needs your answer",
  ready: "Ready for review",
  blocked: "Blocked",
  failed: "Failed",
  done: "Done",
};

/** One readable line for any rejected call, so every failure reaches the user the same way. */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Tickets from the server, refetched on every change signal. */
function useTickets() {
  const rpc = useRpc<typeof rpcContract>();
  const [tickets, setTickets] = useState<TicketView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refetch = useCallback(() => {
    rpc.call("tickets_list").then(
      (result) => {
        setTickets(result.tickets);
        setError(null);
      },
      (cause: unknown) => setError(messageOf(cause)),
    );
  }, [rpc]);
  useEffect(() => {
    refetch();
  }, [refetch]);
  useRealtime(TICKETS_CHANGED_CHANNEL, refetch);
  return { rpc, tickets, error, setError, refetch };
}

/** The rail badge counts tickets waiting on the user, and nothing else. */
function useNeedsYouBadge(): ExperimentalBadge | null {
  const { tickets } = useTickets();
  const count = tickets?.filter((ticket) => ticket.needsPerson).length ?? 0;
  if (count === 0) {
    return null;
  }
  return { count, tone: "warning", label: `${count} ticket(s) need you` };
}

/**
 * A ticket that waits on the user. The parent passes shared handlers that
 * take the ticket, so one pair of handlers serves the whole list.
 */
function TicketCard({
  ticket,
  onOpen,
  onClose,
}: {
  ticket: TicketView;
  onOpen: (ticket: TicketView) => void;
  onClose: (ticketId: string) => void;
}) {
  const handleOpen = useCallback(() => onOpen(ticket), [onOpen, ticket]);
  const handleClose = useCallback(() => onClose(ticket.id), [onClose, ticket.id]);
  return (
    <li className="rounded-lg border border-border bg-card p-3 text-sm">
      <div className="flex items-baseline justify-between gap-2">
        <span className="min-w-0 truncate font-medium">{ticket.title}</span>
        <span className="shrink-0 font-mono text-xs text-muted-foreground">{ticket.id}</span>
      </div>
      <div className="mt-0.5 text-xs text-muted-foreground">
        {STAGE_LABEL[ticket.stage]} · {ticket.projectName}
      </div>
      {ticket.question === null ? null : (
        <p className="mt-2 rounded-md bg-muted px-2 py-1.5">{ticket.question}</p>
      )}
      {ticket.summary === null ? null : (
        <p className="mt-2 line-clamp-4 whitespace-pre-wrap text-muted-foreground">
          {ticket.summary}
        </p>
      )}
      <div className="mt-2 flex gap-2">
        <Button
          size="sm"
          variant="secondary"
          disabled={ticket.workerThreadId === null}
          onClick={handleOpen}
        >
          <Icon name="ExternalLink" className="size-3.5" />
          Open
        </Button>
        <Button size="sm" variant="ghost" onClick={handleClose}>
          <Icon name="Check" className="size-3.5" />
          Close
        </Button>
      </div>
    </li>
  );
}

/** Compact row for tickets that need nothing from the user. */
function InFlightRow({
  ticket,
  onOpen,
}: {
  ticket: TicketView;
  onOpen: (ticket: TicketView) => void;
}) {
  const handleOpen = useCallback(() => onOpen(ticket), [onOpen, ticket]);
  return (
    <li className="flex items-center gap-2">
      <span className="font-mono text-xs text-muted-foreground">{ticket.id}</span>
      <button
        type="button"
        className="min-w-0 flex-1 truncate text-left hover:underline disabled:no-underline"
        disabled={ticket.workerThreadId === null}
        onClick={handleOpen}
      >
        {ticket.title}
      </button>
      <span className="shrink-0 text-xs text-muted-foreground">{STAGE_LABEL[ticket.stage]}</span>
    </li>
  );
}

function TicketsAside() {
  const { rpc, tickets, error, setError, refetch } = useTickets();
  const navigate = useBbNavigate();
  const needsYou = tickets?.filter((ticket) => ticket.needsPerson) ?? [];
  const inFlight = tickets?.filter((ticket) => !ticket.needsPerson) ?? [];
  // A failed close is shown, not swallowed: the ticket would otherwise just stay put.
  const close = useCallback(
    (ticketId: string) => {
      rpc.call("ticket_close", { ticketId }).then(refetch, (cause: unknown) => {
        setError(`Could not close ${ticketId}: ${messageOf(cause)}`);
      });
    },
    [rpc, refetch, setError],
  );
  // Only tickets with a worker thread have somewhere to open.
  const openWorker = useCallback(
    (ticket: TicketView) => {
      if (ticket.workerThreadId !== null) {
        navigate.toThread(ticket.workerThreadId, { split: true });
      }
    },
    [navigate],
  );
  return (
    <aside className="flex w-80 shrink-0 flex-col gap-4 overflow-y-auto border-l border-border p-3">
      {error === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <section>
        <h2 className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
          Needs you ({needsYou.length})
        </h2>
        {needsYou.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing waits on you.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {needsYou.map((ticket) => (
              <TicketCard key={ticket.id} ticket={ticket} onOpen={openWorker} onClose={close} />
            ))}
          </ul>
        )}
      </section>
      {inFlight.length === 0 ? null : (
        <section>
          <h2 className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
            In progress ({inFlight.length})
          </h2>
          <ul className="flex flex-col gap-1 text-sm">
            {inFlight.map((ticket) => (
              <InFlightRow key={ticket.id} ticket={ticket} onOpen={openWorker} />
            ))}
          </ul>
        </section>
      )}
    </aside>
  );
}

function SuperAgentPage() {
  const rpc = useRpc<typeof rpcContract>();
  const [threadId, setThreadId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    rpc.call("ensure_orchestrator").then(
      (result) => setThreadId(result.threadId),
      (cause: unknown) => setError(messageOf(cause)),
    );
  }, [rpc]);
  return (
    <div className="flex h-full min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        {threadId === null ? (
          <div role="status" className="m-auto text-sm text-muted-foreground">
            {error ?? "Starting the Super Agent…"}
          </div>
        ) : (
          <ThreadChat threadId={threadId} />
        )}
      </div>
      <TicketsAside />
    </div>
  );
}

const pluginApp = definePluginApp((app) => {
  app.slots.navPanel({
    id: NAV_PANEL_ID,
    title: ORCHESTRATOR_TITLE,
    icon: NAV_PANEL_ICON,
    path: NAV_PANEL_PATH,
    component: SuperAgentPage,
    experimental_useBadge: useNeedsYouBadge,
  });
});

export default pluginApp;
