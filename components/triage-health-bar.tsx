/**
 * System health strip for the Triage Inbox panel: worker slot utilization,
 * notice delivery mode, live orchestrator context meter, and manual compact
 * or clear actions so the operator can verify router hygiene at a glance.
 */

// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useCallback, useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { Icon } from "@/components/ui/icon.tsx";
import { NOTICE_MODE_LABEL } from "@/lib/tickets.ts";
import type { ContextAction } from "../src/orchestrator-context.ts";
import type { InboxState, OrchestratorContextViewDto } from "../src/rpc.ts";

const TOKENS_PER_K = 1000;
const HIGH_CONTEXT_PERCENT = 70;
const COMPACT_ICON = "Minimize2";
const CLEAR_ICON = "Trash2";

function formatTokens(tokens: number): string {
  if (tokens < TOKENS_PER_K) {
    return `${tokens}`;
  }
  return `${(tokens / TOKENS_PER_K).toFixed(1)}k`;
}

function ContextMeter({
  context,
  busy,
  onAction,
  sharesPhoneRow = false,
}: {
  context: OrchestratorContextViewDto;
  busy: boolean;
  onAction: (action: ContextAction) => void;
  /** On a phone, put the buttons in the parent's row, with the usage on a line of its own above. */
  sharesPhoneRow?: boolean;
}) {
  const ceiling = context.autoCompactAtTokens ?? context.contextWindowTokens;
  const toneClass =
    context.percentUsed >= HIGH_CONTEXT_PERCENT
      ? "text-destructive font-medium"
      : "text-foreground";
  const handleCompact = useCallback(() => onAction("compact"), [onAction]);
  const handleClear = useCallback(() => onAction("clear"), [onAction]);
  return (
    <div className={`flex flex-wrap items-center gap-2 ${sharesPhoneRow ? "max-md:contents" : ""}`}>
      <span className={`text-xs ${toneClass} ${sharesPhoneRow ? "max-md:w-full" : ""}`}>
        Router context: {context.percentUsed}% ({formatTokens(context.usedTokens)} /{" "}
        {formatTokens(ceiling)})
      </span>
      <Button size="sm" variant="outline" disabled={busy} onClick={handleCompact}>
        <Icon name={COMPACT_ICON} className="size-3.5" />
        <span>Compact</span>
      </Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={handleClear}>
        <Icon name={CLEAR_ICON} className="size-3.5" />
        <span>Clear</span>
      </Button>
    </div>
  );
}

interface TriageHealthBarProps {
  inbox: InboxState;
  onContextAction: (action: ContextAction) => Promise<boolean>;
}

function emptyContextSummary(archivedThreads: number, activeThreads: number): string {
  if (archivedThreads > 0) {
    return `${archivedThreads} archived`;
  }
  if (activeThreads === 0) {
    return "No Super Agent threads yet";
  }
  return "Context meter inside each thread";
}

function TriageHealthBar({ inbox, onContextAction }: TriageHealthBarProps) {
  const [busy, setBusy] = useState(false);
  const queued = inbox.open.filter((ticket) => ticket.stage === "queued").length;
  const activeThreads = inbox.sessions.filter((session) => session.archivedAt === null).length;
  const archivedThreads = inbox.sessions.length - activeThreads;
  const threadNoun = activeThreads === 1 ? "thread" : "threads";

  const handleAction = useCallback(
    (action: ContextAction) => {
      setBusy(true);
      onContextAction(action).finally(() => setBusy(false));
    },
    [onContextAction],
  );

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-4 py-3">
      <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
        <span className="font-medium text-foreground">
          {inbox.working}/{inbox.maxWorkers} workers active
        </span>
        <span>
          · {activeThreads} active {threadNoun}
        </span>
        {queued === 0 ? null : <span>· {queued} queued</span>}
        <span>· {NOTICE_MODE_LABEL[inbox.noticeMode]}</span>
      </div>
      {inbox.context === null ? (
        <span className="text-xs text-muted-foreground">
          {emptyContextSummary(archivedThreads, activeThreads)}
        </span>
      ) : (
        <ContextMeter context={inbox.context} busy={busy} onAction={handleAction} />
      )}
    </div>
  );
}

export { ContextMeter, TriageHealthBar };
