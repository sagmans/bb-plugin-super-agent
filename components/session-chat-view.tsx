/**
 * Live chat view for one hidden Super Agent session (`subPath === "thread/<threadId>"`).
 *
 * Renders BB's native `ThreadChat` with inherited permissions under a compact
 * session header showing linked worker tickets, on-demand context hygiene
 * controls, and explicit archive/restore actions.
 */

import { ThreadChat, useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CacheSign } from "@/components/cache-sign.tsx";
import { ContextMeter } from "@/components/triage-health-bar.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Icon } from "@/components/ui/icon.tsx";
import { useActionError } from "@/lib/action-errors.ts";
import { useArchiveShortcutTarget } from "@/lib/archive-session-command.ts";
import { SUBPATH_INBOX, SUBPATH_NEW } from "@/lib/session-routes.ts";
import { useTicketActions } from "@/lib/ticket-actions.ts";
import { STAGE_LABEL, useInbox, useSessions } from "@/lib/tickets.ts";
import { INBOX_PANEL_PATH, TICKETS_CHANGED_CHANNEL } from "../src/constants.ts";
import type { ContextAction } from "../src/orchestrator-context.ts";
import type { OrchestratorContextViewDto, rpcContract } from "../src/rpc.ts";
import type { SessionView, TicketView } from "../src/views.ts";

const ARCHIVE_ICON = "Archive";
const RESTORE_ICON = "ArchiveRestore";
const WORKER_LINK_ICON = "ExternalLink";
const NEW_THREAD_ICON = "Plus";

function useSessionContext(threadId: string): {
  context: OrchestratorContextViewDto | null;
  refreshContext: () => void;
} {
  const rpc = useRpc<typeof rpcContract>();
  const [context, setContext] = useState<OrchestratorContextViewDto | null>(null);
  const requestIdRef = useRef(0);

  const refreshContext = useCallback(() => {
    requestIdRef.current += 1;
    const requestId = requestIdRef.current;
    rpc.call("session_context", { threadId }).then(
      (result) => {
        if (requestIdRef.current === requestId) {
          setContext(result.context);
        }
      },
      () => {
        if (requestIdRef.current === requestId) {
          setContext(null);
        }
      },
    );
  }, [rpc, threadId]);

  useEffect(() => {
    refreshContext();
    return () => {
      requestIdRef.current += 1;
    };
  }, [refreshContext]);

  useRealtime(TICKETS_CHANGED_CHANNEL, refreshContext);

  return { context, refreshContext };
}

function LinkedWorkerChip({
  ticket,
  onOpenWorker,
}: {
  ticket: TicketView;
  onOpenWorker: (workerThreadId: string) => void;
}) {
  const handleOpen = useCallback(() => {
    if (ticket.workerThreadId !== null) {
      onOpenWorker(ticket.workerThreadId);
    }
  }, [onOpenWorker, ticket.workerThreadId]);

  if (ticket.workerThreadId === null) {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted px-2 py-0.5 text-xs text-muted-foreground">
        <span className="font-mono">{ticket.displayKey}</span>
        <span>· {STAGE_LABEL[ticket.stage]}</span>
      </span>
    );
  }
  return (
    <Button
      size="sm"
      variant="outline"
      className="h-6 gap-1.5 px-2 text-xs font-normal"
      onClick={handleOpen}
    >
      <span className="font-mono font-medium">{ticket.displayKey}</span>
      <span className="text-muted-foreground">· {STAGE_LABEL[ticket.stage]}</span>
      <Icon name={WORKER_LINK_ICON} className="size-3 text-muted-foreground" />
    </Button>
  );
}

function SessionHeaderBar({
  session,
  linkedTickets,
  context,
  contextBusy,
  archiveBusy,
  onContextAction,
  onToggleArchive,
  onOpenWorker,
}: {
  session: SessionView;
  linkedTickets: readonly TicketView[];
  context: OrchestratorContextViewDto | null;
  contextBusy: boolean;
  archiveBusy: boolean;
  onContextAction: (action: ContextAction) => void;
  onToggleArchive: () => void;
  onOpenWorker: (workerThreadId: string) => void;
}) {
  const archived = session.archivedAt !== null;
  return (
    <div className="flex flex-col gap-2 border-b border-border bg-card/50 px-4 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <CacheSign threadId={session.threadId} />
          <h2 className="truncate text-sm font-medium text-foreground">{session.title}</h2>
          {archived ? (
            <span className="shrink-0 rounded-md border border-border bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
              Archived
            </span>
          ) : null}
          {session.legacy ? (
            <span className="shrink-0 rounded-md border border-border bg-muted px-2 py-0.5 text-xs text-muted-foreground">
              Legacy
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {context === null ? null : (
            <ContextMeter context={context} busy={contextBusy} onAction={onContextAction} />
          )}
          <Button size="sm" variant="outline" disabled={archiveBusy} onClick={onToggleArchive}>
            <Icon name={archived ? RESTORE_ICON : ARCHIVE_ICON} className="size-3.5" />
            <span>{archived ? "Restore" : "Archive"}</span>
          </Button>
        </div>
      </div>

      {linkedTickets.length === 0 ? null : (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-muted-foreground">Workers:</span>
          {linkedTickets.map((ticket) => (
            <LinkedWorkerChip key={ticket.id} ticket={ticket} onOpenWorker={onOpenWorker} />
          ))}
        </div>
      )}
    </div>
  );
}

function MissingSessionState({
  onNewThread,
  onOpenInbox,
}: {
  onNewThread: () => void;
  onOpenInbox: () => void;
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
      <p className="text-sm font-medium text-foreground">
        This Super Agent thread is no longer available.
      </p>
      <p className="max-w-md text-xs text-muted-foreground">
        It may have been removed or pruned from Super Agent history. Start a new thread or return to
        the Triage Inbox.
      </p>
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button size="sm" variant="default" onClick={onNewThread}>
          <Icon name={NEW_THREAD_ICON} className="size-3.5" />
          <span>New Super Agent Thread</span>
        </Button>
        <Button size="sm" variant="outline" onClick={onOpenInbox}>
          <span>Back to Triage Inbox</span>
        </Button>
      </div>
    </div>
  );
}

/**
 * Archive and restore for one session view. The header button and the
 * archive shortcut both go through here, so they share one busy state and
 * one archive path; the shortcut only ever archives.
 */
function useSessionArchive(threadId: string, session: SessionView | undefined) {
  const { archiveSession, unarchiveSession } = useTicketActions();
  const [archiveBusy, setArchiveBusy] = useState(false);

  const runArchiveAction = useCallback((work: Promise<boolean>) => {
    setArchiveBusy(true);
    work.finally(() => setArchiveBusy(false));
  }, []);
  const archive = useCallback(
    () => runArchiveAction(archiveSession(threadId)),
    [runArchiveAction, archiveSession, threadId],
  );
  const handleToggleArchive = useCallback(() => {
    if (session === undefined) {
      return;
    }
    if (session.archivedAt === null) {
      archive();
    } else {
      runArchiveAction(unarchiveSession(threadId));
    }
  }, [session, archive, runArchiveAction, unarchiveSession, threadId]);

  const shortcutRootRef = useArchiveShortcutTarget(
    session?.archivedAt === null && !archiveBusy,
    archive,
  );
  return { archiveBusy, handleToggleArchive, shortcutRootRef };
}

function useSessionChatNavigation(threadId: string) {
  const navigate = useBbNavigate();
  const { contextAction } = useTicketActions();
  const [contextBusy, setContextBusy] = useState(false);
  const { context, refreshContext } = useSessionContext(threadId);

  const handleContextAction = useCallback(
    (action: ContextAction) => {
      setContextBusy(true);
      contextAction(action, threadId).finally(() => {
        setContextBusy(false);
        refreshContext();
      });
    },
    [contextAction, refreshContext, threadId],
  );
  const openWorker = useCallback(
    (workerThreadId: string) => navigate.toThread(workerThreadId),
    [navigate],
  );
  const openNewThread = useCallback(
    () => navigate.toPluginPanel(INBOX_PANEL_PATH, { subPath: SUBPATH_NEW }),
    [navigate],
  );
  const openInbox = useCallback(
    () => navigate.toPluginPanel(INBOX_PANEL_PATH, { subPath: SUBPATH_INBOX }),
    [navigate],
  );
  return { context, contextBusy, handleContextAction, openWorker, openNewThread, openInbox };
}

function SessionChatView({ threadId }: { threadId: string }) {
  const { inbox } = useInbox();
  const { sessions } = useSessions();
  const actionError = useActionError();
  const nav = useSessionChatNavigation(threadId);

  const session = useMemo(
    () => sessions?.find((candidate) => candidate.threadId === threadId),
    [sessions, threadId],
  );
  const linkedTickets = useMemo(() => {
    if (inbox === null) {
      return [];
    }
    return [...inbox.open, ...inbox.closed].filter(
      (ticket) => ticket.orchestratorThreadId === threadId,
    );
  }, [inbox, threadId]);
  const { archiveBusy, handleToggleArchive, shortcutRootRef } = useSessionArchive(
    threadId,
    session,
  );

  if (inbox !== null && session === undefined) {
    return <MissingSessionState onNewThread={nav.openNewThread} onOpenInbox={nav.openInbox} />;
  }

  return (
    <div ref={shortcutRootRef} className="flex h-full min-h-0 flex-col">
      {session === undefined ? null : (
        <SessionHeaderBar
          session={session}
          linkedTickets={linkedTickets}
          context={nav.context}
          contextBusy={nav.contextBusy}
          archiveBusy={archiveBusy}
          onContextAction={nav.handleContextAction}
          onToggleArchive={handleToggleArchive}
          onOpenWorker={nav.openWorker}
        />
      )}
      {actionError === null ? null : (
        <p
          role="alert"
          className="border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-xs text-destructive"
        >
          {actionError}
        </p>
      )}
      <div className="min-h-0 flex-1">
        <ThreadChat
          key={threadId}
          threadId={threadId}
          variant="full"
          layout="contained"
          permissionPolicy="inherit"
          className="h-full"
        />
      </div>
    </div>
  );
}

export { SessionChatView };
