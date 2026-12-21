/**
 * Filter helpers, empty states, error banner, and ticket list rendering for the
 * Triage Inbox view. Kept separate from `components/triage-inbox.tsx` so both
 * files remain focused and concise.
 */

// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useCallback } from "react";
import { TriageTicketCard } from "@/components/triage-ticket-card.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Icon } from "@/components/ui/icon.tsx";
import { Input } from "@/components/ui/input.tsx";
import { useTicketActions } from "@/lib/ticket-actions.ts";
import {
  ALL_PROJECTS,
  emptyMessageFor,
  type InboxTab,
  type InputChangeEvent,
  type SelectChangeEvent,
} from "@/lib/triage-inbox-filters.ts";
import type { TicketView } from "../src/views.ts";

const NEW_THREAD_ICON = "Plus";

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

export { FilterBar, InboxErrorBanner, TicketListSection };
