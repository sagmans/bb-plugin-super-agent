/**
 * Presentational sidebar rows, bucket toggle, filter inputs, and inbox link for
 * `SuperAgentSidebar`. Kept separate to keep the sidebar component focused and
 * well below file-size limits.
 */

// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useCallback, useState } from "react";
import { CacheSign } from "@/components/cache-sign.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Icon } from "@/components/ui/icon.tsx";
import { Input } from "@/components/ui/input.tsx";
import {
  emptyThreadMessage,
  type InputChangeEvent,
  type SessionBucket,
  sessionStatusLabel,
  sessionStatusTone,
} from "@/lib/sidebar-filters.ts";
import { formatRelativeTime } from "@/lib/tickets.ts";
import type { SessionView } from "../src/views.ts";

const INBOX_ICON = "Inbox";
const ARCHIVE_ICON = "Archive";
const RESTORE_ICON = "ArchiveRestore";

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
          <CacheSign threadId={session.threadId} />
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
    return (
      <p className="px-2 py-3 text-xs text-muted-foreground">
        {emptyThreadMessage(bucket, search)}
      </p>
    );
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

/**
 * One Active / Archived toggle; pressed shows the bucket on screen.
 * Kept last in the file so AST function-length analyzers count the JSX cleanly.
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

export { SessionFilters, SessionListContent, TriageInboxLink };
