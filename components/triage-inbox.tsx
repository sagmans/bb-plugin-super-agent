/**
 * Unified Super Agent `navPanel`: routes between the Triage Inbox (`""`), the
 * bare draft composer (`"new"`), and live hidden Super Agent threads
 * (`"thread/<threadId>"`), while exposing page-title and header-action slots
 * that stay synchronized with the active route.
 */

import { type PluginNavPanelProps, useBbNavigate } from "@get-bb/plugin-sdk/app";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useCallback, useMemo, useState } from "react";
import { NewSessionComposer } from "@/components/new-session-composer.tsx";
import { SessionChatView } from "@/components/session-chat-view.tsx";
import { TriageHealthBar } from "@/components/triage-health-bar.tsx";
import {
  FilterBar,
  InboxErrorBanner,
  TicketListSection,
} from "@/components/triage-inbox-sections.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Icon } from "@/components/ui/icon.tsx";
import { useActionError } from "@/lib/action-errors.ts";
import { OPENER_MARKER_PROPS } from "@/lib/archive-session-command.ts";
import { parseSuperAgentRoute, SUBPATH_NEW, sessionSubPath } from "@/lib/session-routes.ts";
import { useTicketActions } from "@/lib/ticket-actions.ts";
import { useInbox } from "@/lib/tickets.ts";
import {
  ALL_PROJECTS,
  distinctProjects,
  groupTickets,
  type InboxTab,
  matchesFilters,
  selectActiveList,
} from "@/lib/triage-inbox-filters.ts";
import { INBOX_PANEL_PATH } from "../src/constants.ts";
import type { InboxState } from "../src/rpc.ts";

const REFRESH_ICON = "RotateCcw";
const NEW_THREAD_ICON = "Plus";

/** Compact controls shown on the right of BB's shared navPanel title bar. */
function TriageHeaderActions({ subPath }: PluginNavPanelProps) {
  const navigate = useBbNavigate();
  const { inbox, refresh } = useInbox();
  const route = parseSuperAgentRoute(subPath);
  const openNewThread = useCallback(
    () => navigate.toPluginPanel(INBOX_PANEL_PATH, { subPath: SUBPATH_NEW }),
    [navigate],
  );
  return (
    <div className="flex items-center gap-2">
      {inbox === null ? null : (
        <span className="hidden text-xs text-muted-foreground sm:inline">
          {inbox.working}/{inbox.maxWorkers} busy
        </span>
      )}
      <Button size="sm" variant="ghost" aria-label="Refresh Super Agent" onClick={refresh}>
        <Icon name={REFRESH_ICON} className="size-3.5" />
      </Button>
      {route.kind === "new" ? null : (
        <Button size="sm" variant="secondary" onClick={openNewThread}>
          <Icon name={NEW_THREAD_ICON} className="size-3.5" />
          <span>New thread</span>
        </Button>
      )}
    </div>
  );
}

function useTriageInboxNavigation(inbox: InboxState | null) {
  const navigate = useBbNavigate();
  const [tab, setTab] = useState<InboxTab>("needs-you");
  const [project, setProject] = useState(ALL_PROJECTS);
  const [search, setSearch] = useState("");

  const groups = useMemo(() => groupTickets(inbox), [inbox]);
  const projects = useMemo(() => distinctProjects(inbox), [inbox]);
  const visible = useMemo(
    () => selectActiveList(tab, groups).filter((ticket) => matchesFilters(ticket, project, search)),
    [tab, groups, project, search],
  );
  const openNewThread = useCallback(
    () => navigate.toPluginPanel(INBOX_PANEL_PATH, { subPath: SUBPATH_NEW }),
    [navigate],
  );
  const openThread = useCallback((threadId: string) => navigate.toThread(threadId), [navigate]);
  const openSession = useCallback(
    (threadId: string) =>
      navigate.toPluginPanel(INBOX_PANEL_PATH, { subPath: sessionSubPath(threadId) }),
    [navigate],
  );

  return {
    tab,
    setTab,
    project,
    setProject,
    search,
    setSearch,
    groups,
    projects,
    visible,
    openNewThread,
    openThread,
    openSession,
  };
}

function TriageInboxView() {
  const { inbox, error: loadError } = useInbox();
  const actionError = useActionError();
  const { contextAction } = useTicketActions();
  const view = useTriageInboxNavigation(inbox);

  return (
    <div className="h-full overflow-y-auto p-4 md:p-5">
      <div className="flex flex-col gap-4">
        <InboxErrorBanner error={actionError ?? loadError} />
        {inbox === null ? (
          <p className="text-sm text-muted-foreground">Loading Super Agent inbox…</p>
        ) : (
          <TriageHealthBar inbox={inbox} onContextAction={contextAction} />
        )}
        <FilterBar
          tab={view.tab}
          onTabChange={view.setTab}
          counts={{
            needsYou: view.groups.needsYou.length,
            inFlight: view.groups.inFlight.length,
            closed: view.groups.closed.length,
          }}
          projects={view.projects}
          project={view.project}
          onProjectChange={view.setProject}
          search={view.search}
          onSearchChange={view.setSearch}
        />
        <TicketListSection
          visible={view.visible}
          tab={view.tab}
          filtered={view.project !== ALL_PROJECTS || view.search.trim() !== ""}
          onNewThread={view.openNewThread}
          onOpenThread={view.openThread}
          onOpenSession={view.openSession}
        />
      </div>
    </div>
  );
}

function TriageInbox({ subPath }: PluginNavPanelProps) {
  const route = parseSuperAgentRoute(subPath);
  if (route.kind === "thread") {
    return <SessionChatView threadId={route.threadId} />;
  }
  // Both open a chat in place, so a click here still counts as working in Super Agent.
  return (
    <div {...OPENER_MARKER_PROPS} className="contents">
      {route.kind === "new" ? <NewSessionComposer /> : <TriageInboxView />}
    </div>
  );
}

export { TriageHeaderActions, TriageInbox };
