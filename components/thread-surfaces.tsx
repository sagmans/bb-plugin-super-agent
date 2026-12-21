/**
 * Native BB thread surfaces for Super Agent workers:
 * - `experimental_threadRowMetadata`: compact ticket stage & tracker issue
 *   badge directly under worker rows in bb's thread list.
 * - `experimental_threadContextCardRow`: native context-card rows inside an
 *   open worker thread linking back to the Triage Inbox and showing delivery
 *   or issue details.
 */

import {
  type ExperimentalThreadContextCardProps,
  type ExperimentalThreadContextSegmentProps,
  type ExperimentalThreadRowMetadataProps,
  experimental_ThreadContextCardRow as ThreadContextCardRow,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useCallback, useMemo } from "react";
import { Button } from "@/components/ui/button.tsx";
import { Icon } from "@/components/ui/icon.tsx";
import { sessionSubPath } from "@/lib/session-routes.ts";
import { isHttpUrl, STAGE_LABEL, useTickets } from "@/lib/tickets.ts";
import { INBOX_PANEL_PATH, SIDEBAR_SECTION_ICON } from "../src/constants.ts";
import type { TicketView } from "../src/views.ts";

const DELIVERY_ICON = "FileText";
const ISSUE_ICON = "GitBranch";
const SESSION_ICON = "MessageSquare";

type TicketByWorker = ReadonlyMap<string, TicketView>;

function rowToneClass(ticket: TicketView): string {
  if (ticket.stage === "failed" || ticket.stage === "blocked") {
    return "text-destructive";
  }
  return ticket.needsPerson ? "text-foreground font-medium" : "text-muted-foreground";
}

/** Compact row badge shown under worker thread titles when Row Metadata is enabled. */
function TicketRowMetadata({ thread, data }: ExperimentalThreadRowMetadataProps<TicketByWorker>) {
  const ticket = data.get(thread.id);
  if (ticket === undefined) {
    return null;
  }
  const internalSuffix = ticket.issues.length === 0 ? "" : ` (${ticket.id})`;
  const issuesSuffix = ticket.issues.length > 1 ? ` · ${ticket.issues.join(", ")}` : "";
  const tooltip = `${ticket.displayKey}${internalSuffix} · ${STAGE_LABEL[ticket.stage]}${issuesSuffix}`;
  return (
    <span
      className={`inline-flex items-center gap-1 text-xs ${rowToneClass(ticket)}`}
      title={tooltip}
    >
      <Icon name={SIDEBAR_SECTION_ICON} className="size-3 shrink-0" />
      <span className="font-mono">{ticket.displayKey}</span>
      <span>· {STAGE_LABEL[ticket.stage]}</span>
    </span>
  );
}

/** Shared worker-ticket lookup and inbox navigation for native worker thread surfaces. */
function useWorkerTicketContext(threadId: string) {
  const { tickets } = useTickets();
  const navigate = useBbNavigate();
  const ticket = useMemo(
    () => tickets?.find((candidate) => candidate.workerThreadId === threadId),
    [tickets, threadId],
  );
  const openInbox = useCallback(() => {
    navigate.toPluginPanel(INBOX_PANEL_PATH);
  }, [navigate]);
  return { ticket, navigate, openInbox };
}

function TicketContextDetails({
  ticket,
  onOpenSession,
  onOpenDelivery,
}: {
  ticket: TicketView;
  onOpenSession: () => void;
  onOpenDelivery: () => void;
}) {
  const delivery = ticket.delivery?.trim() ?? null;
  const deliveryClickable = delivery !== null && isHttpUrl(delivery);
  const issuesText = ticket.issues.join(", ");
  const issuesPrefix = ticket.issues.length === 1 ? "Issue" : "Issues";
  return (
    <>
      {ticket.orchestratorThreadId === null ? null : (
        <ThreadContextCardRow
          icon={SESSION_ICON}
          label="Super Agent thread"
          trailing="Open"
          title={`Open the originating Super Agent thread for ${ticket.displayKey}`}
          onClick={onOpenSession}
        />
      )}
      {ticket.issues.length === 0 ? null : (
        <ThreadContextCardRow
          icon={ISSUE_ICON}
          label={`${issuesPrefix} ${issuesText}`}
          title={`Tracked Linear ${issuesPrefix.toLowerCase()} for ${ticket.id}: ${issuesText}`}
        />
      )}
      {delivery === null ? null : (
        <ThreadContextCardRow
          icon={DELIVERY_ICON}
          label={delivery}
          title={`Delivery: ${delivery}`}
          onClick={deliveryClickable ? onOpenDelivery : undefined}
        />
      )}
    </>
  );
}

/** Native context-card rows shown inside an open worker thread pane. */
function TicketContextCardRow({ threadId }: ExperimentalThreadContextCardProps) {
  const { ticket, navigate, openInbox } = useWorkerTicketContext(threadId);
  const openSession = useCallback(() => {
    if (ticket?.orchestratorThreadId !== null && ticket?.orchestratorThreadId !== undefined) {
      navigate.toPluginPanel(INBOX_PANEL_PATH, {
        subPath: sessionSubPath(ticket.orchestratorThreadId),
      });
    }
  }, [navigate, ticket?.orchestratorThreadId]);
  const openDelivery = useCallback(() => {
    if (ticket?.delivery !== null && ticket?.delivery !== undefined && isHttpUrl(ticket.delivery)) {
      navigate.openUrl(ticket.delivery.trim());
    }
  }, [navigate, ticket?.delivery]);

  if (ticket === undefined) {
    return null;
  }
  return (
    <div className="contents">
      <ThreadContextCardRow
        icon={SIDEBAR_SECTION_ICON}
        label={`${ticket.displayKey} · ${STAGE_LABEL[ticket.stage]}`}
        trailing="Inbox"
        title={`Open ${ticket.displayKey} (${ticket.id}) in Super Agent Triage Inbox`}
        onClick={openInbox}
      />
      <TicketContextDetails
        ticket={ticket}
        onOpenSession={openSession}
        onOpenDelivery={openDelivery}
      />
    </div>
  );
}

/** Compact banner segment shown above the worker thread composer in default banner mode. */
function TicketContextSegmentSummary({ threadId }: ExperimentalThreadContextSegmentProps) {
  const { ticket, openInbox } = useWorkerTicketContext(threadId);
  if (ticket === undefined) {
    return null;
  }
  const delivery = ticket.delivery?.trim() ?? null;
  const label = `${ticket.displayKey} · ${STAGE_LABEL[ticket.stage]}`;
  return (
    <Button
      size="sm"
      variant="ghost"
      className="h-6 max-w-full gap-1.5 px-1.5 text-xs font-normal"
      onClick={openInbox}
    >
      <Icon name={SIDEBAR_SECTION_ICON} className="size-3.5 shrink-0" />
      <span className="font-medium text-foreground">{label}</span>
      {delivery === null ? null : (
        <span className="truncate text-muted-foreground">· {delivery}</span>
      )}
    </Button>
  );
}

export { TicketContextCardRow, TicketContextSegmentSummary, TicketRowMetadata };
