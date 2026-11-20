/**
 * Unified Super Agent `navPanel`: routes between the Triage Inbox (`""`), the
 * bare draft composer (`"new"`), and live hidden Super Agent threads
 * (`"thread/<threadId>"`), while exposing page-title and header-action slots
 * that stay synchronized with the active route.
 */

import { type PluginNavPanelProps, useBbNavigate } from "@get-bb/plugin-sdk/app";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { type ChangeEvent, useCallback, useMemo, useState } from "react";
import { NewSessionComposer } from "@/components/new-session-composer.tsx";
import { SessionChatView } from "@/components/session-chat-view.tsx";
import { TriageHealthBar } from "@/components/triage-health-bar.tsx";
import { TriageTicketCard } from "@/components/triage-ticket-card.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Icon } from "@/components/ui/icon.tsx";
import { Input } from "@/components/ui/input.tsx";
import { useActionError } from "@/lib/action-errors.ts";
import { OPENER_MARKER_PROPS } from "@/lib/archive-session-command.ts";
import { parseSuperAgentRoute, SUBPATH_NEW, sessionSubPath } from "@/lib/session-routes.ts";
import { compareByUrgency, useInbox, useTicketActions } from "@/lib/tickets.ts";
import { INBOX_PANEL_PATH } from "../src/constants.ts";
import type { InboxState } from "../src/rpc.ts";
import type { TicketView } from "../src/views.ts";

type InboxTab = "needs-you" | "in-flight" | "closed";
type SelectChangeEvent = ChangeEvent<HTMLSelectElement>;
type InputChangeEvent = ChangeEvent<HTMLInputElement>;

const ALL_PROJECTS = "__all__";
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

function distinctProjects(inbox: InboxState | null): string[] {
  if (inbox === null) {
    return [];
  }
  const names = new Set<string>();
  for (const ticket of [...inbox.open, ...inbox.closed]) {
    names.add(ticket.projectName);
  }
  return [...names].sort((left, right) => left.localeCompare(right));
}

function matchesFilters(ticket: TicketView, project: string, search: string): boolean {
  if (project !== ALL_PROJECTS && ticket.projectName !== project) {
    return false;
  }
  const needle = search.trim().toLowerCase();
  if (needle === "") {
    return true;
  }
  const haystack = [
    ticket.id,
    ticket.displayKey,
    ...ticket.issues,
    ticket.title,
    ticket.projectName,
    ticket.summary,
  ]
    .filter((value): value is string => value !== null)
    .join(" ")
    .toLowerCase();
  return haystack.includes(needle);
}

function selectActiveList(
  tab: InboxTab,
  groups: { needsYou: TicketView[]; inFlight: TicketView[]; closed: TicketView[] },
): TicketView[] {
  if (tab === "needs-you") {
    return groups.needsYou;
  }
  return tab === "in-flight" ? groups.inFlight : groups.closed;
}

function emptyMessageFor(tab: InboxTab, filtered: boolean): string {
  if (filtered) {
    return "No tickets match the current filter.";
  }
  if (tab === "needs-you") {
    return "Nothing needs you right now.";
  }
  return tab === "in-flight" ? "No workers are running or queued." : "No recently closed tickets.";
}

function TabButton({
  id,
  label,
  active,
  onSelect,
}: {
  id: InboxTab;
  label: string;
  active: boolean;
  onSelect: (tab: InboxTab) => void;
}) {
  const handleClick = useCallback(() => onSelect(id), [onSelect, id]);
  return (
    <Button
      size="sm"
      variant={active ? "default" : "ghost"}
      aria-pressed={active}
      onClick={handleClick}
    >
      {label}
    </Button>
  );
}

interface FilterBarProps {
  tab: InboxTab;
  onTabChange: (tab: InboxTab) => void;
  counts: { needsYou: number; inFlight: number; closed: number };
  projects: readonly string[];
  project: string;
  onProjectChange: (project: string) => void;
  search: string;
  onSearchChange: (search: string) => void;
}

function FilterBar({
  tab,
  onTabChange,
  counts,
  projects,
  project,
  onProjectChange,
  search,
  onSearchChange,
}: FilterBarProps) {
  const handleProject = useCallback(
    (event: SelectChangeEvent) => onProjectChange(event.target.value),
    [onProjectChange],
  );
  const handleSearch = useCallback(
    (event: InputChangeEvent) => onSearchChange(event.target.value),
    [onSearchChange],
  );
  const tabs: readonly [InboxTab, string][] = [
    ["needs-you", `Needs you (${counts.needsYou})`],
    ["in-flight", `In flight (${counts.inFlight})`],
    ["closed", `Closed (${counts.closed})`],
  ];
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <fieldset className="m-0 flex flex-wrap items-center gap-1 border-0 p-0">
        <legend className="sr-only">Ticket views</legend>
        {tabs.map(([id, label]) => (
          <TabButton key={id} id={id} label={label} active={tab === id} onSelect={onTabChange} />
        ))}
      </fieldset>
      <div className="flex flex-wrap items-center gap-2">
        {projects.length <= 1 ? null : (
          <select
            aria-label="Filter by project"
            value={project}
            onChange={handleProject}
            className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <option value={ALL_PROJECTS}>All projects ({projects.length})</option>
            {projects.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        )}
        <Input
          aria-label="Search tickets"
          type="search"
          value={search}
          onChange={handleSearch}
          placeholder="Search tickets…"
          className="w-44 text-xs"
        />
      </div>
    </div>
  );
}

function EmptyInboxState({
  tab,
  filtered,
  onNewThread,
}: {
  tab: InboxTab;
  filtered: boolean;
  onNewThread: () => void;
}) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-border px-6 py-10 text-center">
      <p className="text-sm text-muted-foreground">{emptyMessageFor(tab, filtered)}</p>
      {filtered || tab !== "needs-you" ? null : (
        <Button size="sm" variant="secondary" onClick={onNewThread}>
          <Icon name={NEW_THREAD_ICON} className="size-3.5" />
          <span>New Super Agent Thread</span>
        </Button>
      )}
    </div>
  );
}

function TicketListSection({
  visible,
  tab,
  filtered,
  onNewThread,
  onOpenThread,
  onOpenSession,
}: {
  visible: readonly TicketView[];
  tab: InboxTab;
  filtered: boolean;
  onNewThread: () => void;
  onOpenThread: (threadId: string) => void;
  onOpenSession: (threadId: string) => void;
}) {
  const actions = useTicketActions();
  if (visible.length === 0) {
    return <EmptyInboxState tab={tab} filtered={filtered} onNewThread={onNewThread} />;
  }
  return (
    <div className="flex flex-col gap-3">
      {visible.map((ticket) => (
        <TriageTicketCard
          key={ticket.id}
          ticket={ticket}
          onOpenThread={onOpenThread}
          onOpenSession={onOpenSession}
          onReply={actions.reply}
          onRetry={actions.retry}
          onClose={actions.close}
        />
      ))}
    </div>
  );
}

function groupTickets(inbox: InboxState | null) {
  const open = inbox?.open ?? [];
  return {
    needsYou: open.filter((ticket) => ticket.needsPerson).sort(compareByUrgency),
    inFlight: open.filter((ticket) => !ticket.needsPerson),
    closed: inbox?.closed ?? [],
  };
}

function InboxErrorBanner({ error }: { error: string | null }) {
  if (error === null) {
    return null;
  }
  return (
    <p
      role="alert"
      className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
    >
      {error}
    </p>
  );
}

function TriageInboxView() {
  const navigate = useBbNavigate();
  const { inbox, error: loadError } = useInbox();
  const actionError = useActionError();
  const { contextAction } = useTicketActions();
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

  return (
    <div className="h-full overflow-y-auto p-4 md:p-5">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-4">
        <InboxErrorBanner error={actionError ?? loadError} />
        {inbox === null ? (
          <p className="text-sm text-muted-foreground">Loading Super Agent inbox…</p>
        ) : (
          <TriageHealthBar inbox={inbox} onContextAction={contextAction} />
        )}
        <FilterBar
          tab={tab}
          onTabChange={setTab}
          counts={{
            needsYou: groups.needsYou.length,
            inFlight: groups.inFlight.length,
            closed: groups.closed.length,
          }}
          projects={projects}
          project={project}
          onProjectChange={setProject}
          search={search}
          onSearchChange={setSearch}
        />
        <TicketListSection
          visible={visible}
          tab={tab}
          filtered={project !== ALL_PROJECTS || search.trim() !== ""}
          onNewThread={openNewThread}
          onOpenThread={openThread}
          onOpenSession={openSession}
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
