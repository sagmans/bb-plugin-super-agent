/**
 * Context hygiene for stateless Super Agent orchestrator threads.
 *
 * Because the ticket store and live injected index hold all durable routing
 * state, each Super Agent chat history is disposable. Tracking cooldowns and
 * token ceilings per thread lets independent Super Agent sessions compact or
 * clear cleanly without blocking one another.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isThreadGone, reasonOf } from "./bb-errors.ts";
import { withFields } from "./log.ts";
import {
  CONTEXT_LOOKUP_TIMEOUT_MS,
  CONTEXT_MAINTENANCE_COOLDOWN_MS,
  type CONTEXT_POLICIES,
} from "./settings-constants.ts";
import { SupervisorError } from "./supervisor-error.ts";

/** Automatic context hygiene policy selected in plugin settings. */
type ContextPolicy = (typeof CONTEXT_POLICIES)[number];
/** Manual context action offered in the Super Agent workspace and CLI. */
type ContextAction = "compact" | "clear";

/** Snapshot of an orchestrator thread's token budget. */
interface OrchestratorContextView {
  usedTokens: number;
  contextWindowTokens: number;
  autoCompactAtTokens: number | null;
  /** Percentage of the effective ceiling (auto-compact target, else context window). */
  percentUsed: number;
}

/** Readers supplied by settings; read per check so setting changes take effect immediately. */
interface ContextMaintenanceSettings {
  policy: () => ContextPolicy;
  resetPercent: () => number;
  cooldownMs?: number;
}

/** Per-thread maintenance state so concurrent sessions keep independent cooldowns. */
interface ThreadMaintenanceState {
  maintaining: boolean;
  lastMaintainedAt: number;
  lastMaintainedTokens: number;
}

const PERCENT_SCALE = 100;

/** Reads a finite numeric property from an untrusted record, or null when missing. */
function numberField(record: Record<string, unknown> | undefined, key: string): number | null {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Extracts normalized token metrics from bb's `threads.context` answer, or null when absent. */
function parseContextUsage(raw: unknown): OrchestratorContextView | null {
  const usage = (raw as { usage?: Record<string, unknown> | null } | null)?.usage;
  if (usage === null || usage === undefined) {
    return null;
  }
  const snapshot = usage.snapshot as Record<string, unknown> | undefined;
  const used = numberField(snapshot, "usedTokens") ?? numberField(usage, "usedTokens");
  const windowTokens =
    numberField(snapshot, "contextWindowTokens") ?? numberField(usage, "modelContextWindow");
  const autoCompact = numberField(snapshot, "autoCompactAtTokens");
  if (used === null || windowTokens === null || windowTokens <= 0) {
    return null;
  }
  const ceiling = autoCompact !== null && autoCompact > 0 ? autoCompact : windowTokens;
  const percentUsed = Math.min(PERCENT_SCALE, Math.round((used / ceiling) * PERCENT_SCALE));
  return {
    usedTokens: used,
    contextWindowTokens: windowTokens,
    autoCompactAtTokens: autoCompact,
    percentUsed,
  };
}

class OrchestratorContext {
  private readonly bb: BbPluginApi;
  private readonly policy: () => ContextPolicy;
  private readonly resetPercent: () => number;
  private readonly cooldownMs: number;
  private readonly byThread = new Map<string, ThreadMaintenanceState>();

  constructor(bb: BbPluginApi, settings: ContextMaintenanceSettings) {
    this.bb = bb;
    this.policy = settings.policy;
    this.resetPercent = settings.resetPercent;
    this.cooldownMs = settings.cooldownMs ?? CONTEXT_MAINTENANCE_COOLDOWN_MS;
  }

  /** Drops per-thread tracking when a Super Agent session is deleted. */
  forget(threadId: string): void {
    this.byThread.delete(threadId);
  }

  /** Reads an orchestrator thread's current token usage; returns null on missing support or transient failure. */
  async read(threadId: string | null): Promise<OrchestratorContextView | null> {
    if (threadId === null) {
      return null;
    }
    try {
      const response = await this.bb.sdk.threads.context({
        threadId,
        signal: AbortSignal.timeout(CONTEXT_LOOKUP_TIMEOUT_MS),
      });
      return parseContextUsage(response);
    } catch (cause) {
      if (!isThreadGone(cause)) {
        this.bb.log.warn(
          withFields("orchestrator context lookup failed", { threadId, cause: String(cause) }),
        );
      }
      return null;
    }
  }

  /** Runs a user-requested compact or clear against a Super Agent thread. */
  async apply(threadId: string | null, action: ContextAction): Promise<void> {
    if (threadId === null) {
      throw new SupervisorError("No Super Agent thread exists yet.");
    }
    try {
      if (action === "clear") {
        await this.bb.sdk.threads.clearContext({ threadId });
      } else {
        await this.bb.sdk.threads.compact({ threadId });
      }
      this.bb.log.info(withFields("orchestrator context maintained", { threadId, action }));
    } catch (cause) {
      throw new SupervisorError(`Could not ${action} the Super Agent context: ${reasonOf(cause)}`, {
        cause,
      });
    }
  }

  /**
   * Automatically compacts or clears an idle orchestrator when usage crosses
   * the configured threshold. Cooldown + monotonic token check prevent loops
   * when fixed baseline overhead alone sits near the threshold.
   */
  async maintainIfNeeded(threadId: string): Promise<boolean> {
    const policy = this.policy();
    if (policy === "off") {
      return false;
    }
    const state = this.stateFor(threadId);
    if (state.maintaining) {
      return false;
    }
    const now = Date.now();
    if (state.lastMaintainedAt > 0 && now - state.lastMaintainedAt < this.cooldownMs) {
      return false;
    }
    const view = await this.read(threadId);
    if (view === null || view.percentUsed < this.resetPercent()) {
      return false;
    }
    if (state.lastMaintainedTokens > 0 && view.usedTokens <= state.lastMaintainedTokens) {
      return false;
    }
    state.maintaining = true;
    try {
      await this.apply(threadId, policy);
      state.lastMaintainedAt = Date.now();
      state.lastMaintainedTokens = view.usedTokens;
      return true;
    } catch (cause) {
      // Auto-maintenance is best-effort; never interrupt or fail user flow.
      this.bb.log.warn(
        withFields("automatic orchestrator context maintenance skipped", {
          threadId,
          policy,
          percentUsed: view.percentUsed,
          cause: String(cause),
        }),
      );
      return false;
    } finally {
      state.maintaining = false;
    }
  }

  private stateFor(threadId: string): ThreadMaintenanceState {
    let state = this.byThread.get(threadId);
    if (state === undefined) {
      state = { maintaining: false, lastMaintainedAt: 0, lastMaintainedTokens: 0 };
      this.byThread.set(threadId, state);
    }
    return state;
  }
}

export {
  type ContextAction,
  type ContextPolicy,
  OrchestratorContext,
  type OrchestratorContextView,
  parseContextUsage,
};
