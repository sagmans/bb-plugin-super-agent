/**
 * Dedicated Super Agent workspace sidebar (`navPanel.experimental_sidebar`).
 *
 * Replaces BB's main thread list while inside the Super Agent panel so hidden
 * Super Agent threads stay grouped beside Triage Inbox, separated from normal
 * workspace threads and filterable across Active and Archived sessions.
 */

import { type PluginNavPanelProps, useBbNavigate } from "@get-bb/plugin-sdk/app";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { type ChangeEvent, useCallback, useMemo, useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { Icon } from "@/components/ui/icon.tsx";
import { Input } from "@/components/ui/input.tsx";
import { OPENER_MARKER_PROPS } from "@/lib/archive-session-command.ts";
import {
  parseSuperAgentRoute,
  SUBPATH_INBOX,
  SUBPATH_NEW,
  sessionSubPath,
} from "@/lib/session-routes.ts";
import { formatRelativeTime, useSessions, useTicketActions, useTickets } from "@/lib/tickets.ts";
import { INBOX_PANEL_PATH } from "../src/constants.ts";
import type { SessionView } from "../src/views.ts";

type SessionBucket = "active" | "archived";
type InputChangeEvent = ChangeEvent<HTMLInputElement>;

const NEW_THREAD_ICON = "Plus";
const INBOX_ICON = "Inbox";
const ARCHIVE_ICON = "Archive";
const RESTORE_ICON = "ArchiveRestore";

function sessionStatusLabel(session: SessionView): string {
  if (session.needsYouCount > 0) {
    return `${session.needsYouCount} needs you`;
  }
  if (session.workingCount > 0) {
    return `${session.workingCount} working`;
  }
  if (session.openTicketCount > 0) {
    return `${session.openTicketCount} open`;
  }
  return "Idle";
}

function sessionStatusTone(session: SessionView): string {
  if (session.needsYouCount > 0) {
    return "font-medium text-foreground";
  }
  return "text-muted-foreground";
}

function matchesSearch(session: SessionView, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === "") {
    return true;
  }
  const haystack = [session.title, session.threadId, ...session.primaryKeys]
    .join(" ")
    .toLowerCase();
  return haystack.includes(needle);
}

/** One row in the Super Agent sidebar with a non-nested sibling archive or restore button. */
function SessionRow({
  session,
  selected,
  onSelect,
  onToggleArchive,
}: {
  session: SessionView;
  selected: boolean;
  onSelect: (threadId: string) => void;
  onToggleArchive: (session: SessionView) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const archived = session.archivedAt !== null;

  const handleSelect = useCallback(() => onSelect(session.threadId), [onSelect, session.threadId]);
  const handleToggle = useCallback(async () => {
    setBusy(true);
    await onToggleArchive(session);
    setBusy(false);
  }, [onToggleArchive, session]);

  return (
    <li className="flex items-start gap-1">
      <button
        type="button"
        aria-current={selected ? "page" : undefined}
        onClick={handleSelect}
        className={`flex min-w-0 flex-1 flex-col gap-1 rounded-md px-2 py-1.5 text-left transition-colors ${
          selected
            ? "bg-state-active text-foreground"
            : "text-foreground/90 hover:bg-state-hover hover:text-foreground"
        }`}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-sm font-medium">{session.title}</span>
          {session.legacy ? (
            <span className="shrink-0 rounded border border-border bg-muted px-1 py-0.5 text-[10px] font-medium text-muted-foreground">
              Legacy
            </span>
          ) : null}
        </span>
        {session.primaryKeys.length === 0 ? null : (
          <span className="flex flex-wrap gap-1">
            {session.primaryKeys.map((key) => (
              <span
                key={key}
                className="rounded border border-border/80 bg-muted/70 px-1 py-0.5 font-mono text-[10px] text-muted-foreground"
              >
                {key}
              </span>
            ))}
          </span>
        )}
        <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          <span className={`truncate ${sessionStatusTone(session)}`}>
            {sessionStatusLabel(session)}
          </span>
          <span aria-hidden="true">·</span>
          <span className="shrink-0">{formatRelativeTime(session.updatedAt)}</span>
        </span>
      </button>
      <Button
        size="icon"
        variant="ghost"
        disabled={busy}
        className="mt-0.5 size-7 shrink-0"
        aria-label={archived ? `Restore ${session.title}` : `Archive ${session.title}`}
        onClick={handleToggle}
      >
        <Icon name={archived ? RESTORE_ICON : ARCHIVE_ICON} className="size-3.5" />
      </Button>
    </li>
  );
}

function SessionListContent({
  loading,
  bucket,
  search,
  visible,
  selectedThreadId,
  onSelect,
  onToggleArchive,
}: {
  loading: boolean;
  bucket: SessionBucket;
  search: string;
  visible: readonly SessionView[];
  selectedThreadId: string | null;
  onSelect: (threadId: string) => void;
  onToggleArchive: (session: SessionView) => Promise<void>;
}) {
  if (loading) {
    return <p className="px-2 py-3 text-xs text-muted-foreground">Loading threads…</p>;
  }
  if (visible.length === 0) {
    const emptyText =
      search.trim() === ""
        ? bucket === "active"
          ? "No active Super Agent threads yet."
          : "No archived Super Agent threads."
        : "No matching Super Agent threads.";
    return <p className="px-2 py-3 text-xs text-muted-foreground">{emptyText}</p>;
  }
  return (
    <ul className="flex flex-col gap-0.5">
      {visible.map((session) => (
        <SessionRow
          key={session.threadId}
          session={session}
          selected={selectedThreadId === session.threadId}
          onSelect={onSelect}
          onToggleArchive={onToggleArchive}
        />
      ))}
    </ul>
  );
}

/** The Triage Inbox entry with its Needs-you count. */
function TriageInboxLink({
  active,
  needsYouCount,
  onOpen,
}: {
  active: boolean;
  needsYouCount: number;
  onOpen: () => void;
}) {
  return (
    <nav aria-label="Super Agent" className="flex flex-col gap-1">
      <button
        type="button"
        aria-current={active ? "page" : undefined}
        onClick={onOpen}
        className={`flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm transition-colors ${
          active
            ? "bg-state-active font-medium text-foreground"
            : "text-foreground/90 hover:bg-state-hover hover:text-foreground"
        }`}
      >
        <span className="flex min-w-0 items-center gap-2">
          <Icon name={INBOX_ICON} className="size-4 shrink-0" />
          <span className="truncate">Triage Inbox</span>
        </span>
        {needsYouCount === 0 ? null : (
          <span className="shrink-0 rounded-full border border-border bg-secondary px-1.5 py-0.5 text-[11px] font-medium text-foreground">
            {needsYouCount}
          </span>
        )}
      </button>
    </nav>
  );
}

/** Inputs of the Active / Archived toggle and title filter. */
interface SessionFiltersProps {
  bucket: SessionBucket;
  activeCount: number;
  archivedCount: number;
  search: string;
  onSelectActive: () => void;
  onSelectArchived: () => void;
  onSearch: (event: InputChangeEvent) => void;
}

/** Active / Archived bucket toggle and the thread title filter. */
function SessionFilters(props: SessionFiltersProps) {
  const { bucket, activeCount, archivedCount, search, onSelectActive, onSelectArchived, onSearch } =
    props;
  const showsActive = bucket === "active";
  return (
    <div className="flex flex-col gap-1.5 border-t border-border pt-2">
      <fieldset className="m-0 grid grid-cols-2 gap-1 border-0 p-0">
        <legend className="sr-only">Super Agent thread status filter</legend>
        <BucketButton
          pressed={showsActive}
          label={`Active (${activeCount})`}
          onSelect={onSelectActive}
        />
        <BucketButton
          pressed={!showsActive}
          label={`Archived (${archivedCount})`}
          onSelect={onSelectArchived}
        />
      </fieldset>
      <Input
        aria-label="Search Super Agent threads"
        type="search"
        value={search}
        onChange={onSearch}
        placeholder="Filter threads…"
        className="h-7 w-full text-xs"
      />
    </div>
  );
}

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

function SuperAgentSidebar({ subPath }: PluginNavPanelProps) {
  const navigate = useBbNavigate();
  const route = parseSuperAgentRoute(subPath);
  const selectedThreadId = route.kind === "thread" ? route.threadId : null;
  const { sessions, activeSessions, archivedSessions } = useSessions();
  const { tickets } = useTickets();
  const { archiveSession, unarchiveSession } = useTicketActions();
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
  const selectActive = useCallback(() => setBucket("active"), [setBucket]);
  const selectArchived = useCallback(() => setBucket("archived"), [setBucket]);
  const handleSearch = useCallback((event: InputChangeEvent) => setSearch(event.target.value), []);

  return (
    <div {...OPENER_MARKER_PROPS} className="flex h-full min-h-0 flex-col gap-2 p-2">
      <Button
        variant={route.kind === "new" ? "default" : "secondary"}
        className="h-8 w-full justify-start"
        onClick={openNewThread}
      >
        <Icon name={NEW_THREAD_ICON} className="size-4" />
        <span className="truncate">New Super Agent Thread</span>
      </Button>

      <TriageInboxLink
        active={route.kind === "inbox"}
        needsYouCount={needsYouCount}
        onOpen={openInbox}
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
          onSelect={openSession}
          onToggleArchive={toggleArchive}
        />
      </div>
    </div>
  );
}

/**
 * One Active / Archived toggle; pressed shows the bucket on screen.
 *
 * Kept last in the file: lizard 1.24.3 misreads it as spanning the whole sidebar
 * when it sits above `SuperAgentSidebar`, which fails the push-gate length check.
 */
function BucketButton({
  pressed,
  label,
  onSelect,
}: {
  pressed: boolean;
  label: string;
  onSelect: () => void;
}) {
  const variant = pressed ? "secondary" : "ghost";
  return (
    <Button
      size="sm"
      variant={variant}
      aria-pressed={pressed}
      className="h-7 px-2 text-xs"
      onClick={onSelect}
    >
      {label}
    </Button>
  );
}

export { SuperAgentSidebar };
