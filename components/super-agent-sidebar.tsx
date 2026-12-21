/**
 * Dedicated Super Agent workspace sidebar (`navPanel.experimental_sidebar`).
 *
 * Replaces BB's main thread list while inside the Super Agent panel so hidden
 * Super Agent threads stay grouped beside Triage Inbox, separated from normal
 * workspace threads and filterable across Active and Archived sessions.
 */

import { type PluginNavPanelProps, useBbNavigate } from "@get-bb/plugin-sdk/app";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useCallback, useMemo, useState } from "react";
import {
  SessionFilters,
  SessionListContent,
  TriageInboxLink,
} from "@/components/sidebar-sections.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Icon } from "@/components/ui/icon.tsx";
import { OPENER_MARKER_PROPS } from "@/lib/archive-session-command.ts";
import {
  parseSuperAgentRoute,
  SUBPATH_INBOX,
  SUBPATH_NEW,
  sessionSubPath,
} from "@/lib/session-routes.ts";
import { type InputChangeEvent, matchesSearch, type SessionBucket } from "@/lib/sidebar-filters.ts";
import { useTicketActions } from "@/lib/ticket-actions.ts";
import { useSessions, useTickets } from "@/lib/tickets.ts";
import { INBOX_PANEL_PATH } from "../src/constants.ts";
import type { SessionView } from "../src/views.ts";

const NEW_THREAD_ICON = "Plus";

/** Thread the sidebar last navigated to, and whether its bucket still waits for its session to load. */
interface BucketAlignment {
  threadId: string | null;
  pending: boolean;
}

const NO_ALIGNMENT: BucketAlignment = { threadId: null, pending: false };

/**
 * Visible Active / Archived bucket. Navigation sets the tab, so a link to an
 * archived thread opens Archived. Session updates never move it, so archiving
 * or restoring the open thread keeps the user's tab. A navigation stays armed
 * until the thread's session loads, unless the user picks a tab first.
 * Adjusting during render avoids a flash of the wrong tab.
 */
function useBucketFollowingNavigation(
  selectedThreadId: string | null,
  sessions: readonly SessionView[] | null,
): [SessionBucket, (bucket: SessionBucket) => void] {
  const [bucket, setBucket] = useState<SessionBucket>("active");
  const [alignment, setAlignment] = useState<BucketAlignment>(NO_ALIGNMENT);
  const chooseBucket = useCallback((next: SessionBucket) => {
    setBucket(next);
    setAlignment((current) => (current.pending ? { ...current, pending: false } : current));
  }, []);
  const target =
    selectedThreadId === null
      ? undefined
      : sessions?.find((session) => session.threadId === selectedThreadId);
  if (alignment.threadId !== selectedThreadId || (alignment.pending && target !== undefined)) {
    setAlignment({
      threadId: selectedThreadId,
      pending: selectedThreadId !== null && target === undefined,
    });
    if (target !== undefined) {
      setBucket(target.archivedAt === null ? "active" : "archived");
    }
  }
  return [bucket, chooseBucket];
}

function useSidebarNavigation() {
  const navigate = useBbNavigate();
  const { archiveSession, unarchiveSession } = useTicketActions();

  const openNewThread = useCallback(
    () => navigate.toPluginPanel(INBOX_PANEL_PATH, { subPath: SUBPATH_NEW }),
    [navigate],
  );
  const openInbox = useCallback(
    () => navigate.toPluginPanel(INBOX_PANEL_PATH, { subPath: SUBPATH_INBOX }),
    [navigate],
  );
  const openSession = useCallback(
    (threadId: string) =>
      navigate.toPluginPanel(INBOX_PANEL_PATH, { subPath: sessionSubPath(threadId) }),
    [navigate],
  );
  const toggleArchive = useCallback(
    async (session: SessionView) => {
      if (session.archivedAt === null) {
        await archiveSession(session.threadId);
      } else {
        await unarchiveSession(session.threadId);
      }
    },
    [archiveSession, unarchiveSession],
  );
  return { openNewThread, openInbox, openSession, toggleArchive };
}

function SuperAgentSidebar({ subPath }: PluginNavPanelProps) {
  const route = parseSuperAgentRoute(subPath);
  const selectedThreadId = route.kind === "thread" ? route.threadId : null;
  const { sessions, activeSessions, archivedSessions } = useSessions();
  const { tickets } = useTickets();
  const actions = useSidebarNavigation();
  const [bucket, setBucket] = useBucketFollowingNavigation(selectedThreadId, sessions);
  const [search, setSearch] = useState("");

  const needsYouCount = useMemo(
    () => tickets?.filter((ticket) => ticket.needsPerson).length ?? 0,
    [tickets],
  );
  const visible = useMemo(() => {
    const source = bucket === "active" ? activeSessions : archivedSessions;
    return source.filter((session) => matchesSearch(session, search));
  }, [bucket, activeSessions, archivedSessions, search]);

  const selectActive = useCallback(() => setBucket("active"), [setBucket]);
  const selectArchived = useCallback(() => setBucket("archived"), [setBucket]);
  const handleSearch = useCallback((event: InputChangeEvent) => setSearch(event.target.value), []);

  return (
    <div {...OPENER_MARKER_PROPS} className="flex h-full min-h-0 flex-col gap-2 p-2">
      <Button
        variant={route.kind === "new" ? "default" : "secondary"}
        className="h-8 w-full justify-start"
        onClick={actions.openNewThread}
      >
        <Icon name={NEW_THREAD_ICON} className="size-4" />
        <span className="truncate">New Super Agent Thread</span>
      </Button>

      <TriageInboxLink
        active={route.kind === "inbox"}
        needsYouCount={needsYouCount}
        onOpen={actions.openInbox}
      />

      <SessionFilters
        bucket={bucket}
        activeCount={activeSessions.length}
        archivedCount={archivedSessions.length}
        search={search}
        onSelectActive={selectActive}
        onSelectArchived={selectArchived}
        onSearch={handleSearch}
      />

      <div className="min-h-0 flex-1 overflow-y-auto">
        <SessionListContent
          loading={sessions === null}
          bucket={bucket}
          search={search}
          visible={visible}
          selectedThreadId={selectedThreadId}
          onSelect={actions.openSession}
          onToggleArchive={actions.toggleArchive}
        />
      </div>
    </div>
  );
}

export { SuperAgentSidebar };
