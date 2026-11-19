/**
 * Owns the one orchestrator thread: creating it, replacing it when it is
 * gone, delivering coalesced ticket notices via NoticeOutbox, and keeping
 * its context window lean via OrchestratorContext.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { RetryPolicy } from "./backoff.ts";
import { isRequestRefused, isThreadGone, reasonOf } from "./bb-errors.ts";
import {
  ORCHESTRATOR_BOOT_PROMPT,
  ORCHESTRATOR_MODE_SETTING_LABEL,
  ORCHESTRATOR_TITLE,
  ROLE_ORCHESTRATOR,
} from "./constants.ts";
import { withFields } from "./log.ts";
import { type NoticeMode, NoticeOutbox } from "./notice-outbox.ts";
import {
  type ContextAction,
  type ContextPolicy,
  OrchestratorContext,
  type OrchestratorContextView,
} from "./orchestrator-context.ts";
import { type PermissionMode, startWithin } from "./permission-modes.ts";
import { SupervisorError } from "./supervisor-error.ts";
import type { Ticket } from "./ticket-model.ts";
import type { TicketStore } from "./tickets.ts";
import { describeProfile, type WorkerProfile } from "./worker-profile.ts";

/** What the plugin entry decides for the orchestrator. */
interface OrchestratorSettings {
  /** How often, and how far apart, a notice is tried. */
  noticeRetry: RetryPolicy;
  /** Burst window for coalescing rapid worker completions into one digest. */
  noticeCoalesceMs: number;
  /** Delivery mode read on each notice, because settings can change live. */
  noticeMode: () => NoticeMode;
  /**
   * The most access a new chat may start with; see `startWithin`. Read at
   * each creation, because the setting can change while the plugin runs.
   */
  permissionCeiling: () => PermissionMode;
  /** Optional provider/model/effort for a new Super Agent chat. */
  profile: () => WorkerProfile;
  /** Automatic idle context maintenance settings. */
  contextPolicy: () => ContextPolicy;
  contextResetPercent: () => number;
  contextCooldownMs?: number;
}

/** Names the orchestrator profile settings when bb refuses a chat spawn that carried a profile. */
function withOrchestratorProfileHint(cause: unknown, profile: WorkerProfile): unknown {
  const named = describeProfile(profile);
  const refused = cause instanceof Error && isRequestRefused(cause.cause);
  if (named === "" || !refused) {
    return cause;
  }
  return new SupervisorError(
    `${reasonOf(cause)} The Super Agent settings name ${named}; bb refuses a value that it does not know in the same way.`,
    { cause },
  );
}

class Orchestrator {
  private readonly bb: BbPluginApi;
  private readonly store: TicketStore;
  private readonly permissionCeiling: () => PermissionMode;
  private readonly profile: () => WorkerProfile;
  private readonly noticeMode: () => NoticeMode;
  private readonly outbox: NoticeOutbox;
  private readonly context: OrchestratorContext;
  private ensuring: Promise<string> | null = null;

  constructor(bb: BbPluginApi, store: TicketStore, settings: OrchestratorSettings) {
    this.bb = bb;
    this.store = store;
    this.permissionCeiling = settings.permissionCeiling;
    this.profile = settings.profile;
    this.noticeMode = settings.noticeMode;
    this.outbox = new NoticeOutbox(bb, store, {
      retry: settings.noticeRetry,
      coalesceMs: settings.noticeCoalesceMs,
      mode: settings.noticeMode,
    });
    this.context = new OrchestratorContext(bb, {
      policy: settings.contextPolicy,
      resetPercent: settings.contextResetPercent,
      cooldownMs: settings.contextCooldownMs,
    });
  }

  /** Returns the current notice delivery mode for the Inbox health bar and CLI. */
  currentNoticeMode(): NoticeMode {
    return this.noticeMode();
  }

  /** Drops any pending coalescing timer when bb unloads the plugin. */
  dispose(): void {
    this.outbox.dispose();
  }

  /**
   * Returns the orchestrator thread, creating it on first use. A deleted or
   * archived orchestrator is replaced, so the user always has a live chat.
   */
  ensure(): Promise<string> {
    // Two open bb windows must share one creation, or the user would get
    // two orchestrators.
    this.ensuring ??= this.findOrCreate().finally(() => {
      this.ensuring = null;
    });
    return this.ensuring;
  }

  /** Tracks when the orchestrator begins a turn so burst notices wait instead of colliding. */
  onActive(threadId: string): void {
    if (threadId === this.store.orchestratorThreadId) {
      this.outbox.setOrchestratorActive(true);
    }
  }

  /**
   * Called when a thread turns idle. If it is the orchestrator, releases
   * any buffered digest notices and checks whether idle context hygiene is due.
   */
  async onIdle(threadId: string): Promise<void> {
    if (threadId !== this.store.orchestratorThreadId) {
      return;
    }
    this.outbox.setOrchestratorActive(false);
    await this.context.maintainIfNeeded(threadId);
  }

  /** Forgets an orchestrator that was deleted, so the next open creates a new one. */
  async onDeleted(threadId: string): Promise<void> {
    if (threadId === this.store.orchestratorThreadId) {
      this.outbox.setOrchestratorActive(false);
      await this.store.setOrchestrator(null);
    }
  }

  /** Queues one ticket notice through the coalescing outbox. */
  notify(ticket: Ticket, note: string | null): Promise<void> {
    return this.outbox.enqueue(ticket, note);
  }

  /** Reads the orchestrator thread's current token usage snapshot, or null when unavailable. */
  readContext(): Promise<OrchestratorContextView | null> {
    return this.context.read(this.store.orchestratorThreadId);
  }

  /** Runs an explicit compact or clear request on the orchestrator chat. */
  applyContextAction(action: ContextAction): Promise<void> {
    return this.context.apply(this.store.orchestratorThreadId, action);
  }

  private async findOrCreate(): Promise<string> {
    const known = this.store.orchestratorThreadId;
    if (known !== null) {
      try {
        const thread = await this.bb.sdk.threads.get({ threadId: known });
        if (thread.deletedAt === null && thread.archivedAt === null) {
          return known;
        }
      } catch (cause) {
        // Only a thread bb no longer has is replaced; any other failure
        // (a timeout, a restart) must not orphan the user's chat history.
        if (!isThreadGone(cause)) {
          throw new SupervisorError("Could not look up the Super Agent thread. Try again.", {
            cause,
          });
        }
        this.bb.log.warn(
          withFields("orchestrator thread is gone; replacing it", { threadId: known }),
        );
      }
    }
    if (known !== null) {
      // The new thread's first turn can start before spawn returns. With no
      // orchestrator recorded, its role metadata gets it the tools and
      // instructions, as on a first install; the old id would get it nothing.
      await this.store.setOrchestrator(null);
    }
    const projects = await this.bb.sdk.projects.list({ includePersonal: true });
    const personal = projects.find((project) => project.kind === "personal");
    if (personal === undefined) {
      throw new SupervisorError("bb has no personal project to hold the Super Agent thread.");
    }
    const threadId = await this.spawn(personal.id);
    await this.store.setOrchestrator(threadId);
    this.bb.log.info(withFields("orchestrator created", { threadId }));
    return threadId;
  }

  /**
   * Starts the chat thread with its configured permission ceiling and
   * optional provider/model profile. Unusable profile values fail closed
   * before calling bb.
   */
  private async spawn(projectId: string): Promise<string> {
    const ceiling = this.permissionCeiling();
    const profile = this.profile();
    try {
      const thread = await startWithin({
        ceiling,
        subject: "the Super Agent chat",
        settingLabel: ORCHESTRATOR_MODE_SETTING_LABEL,
        log: this.bb.log,
        fields: { projectId, ...profile },
        start: (permissionMode) =>
          this.bb.sdk.threads.spawn({
            projectId,
            environment: { type: "project-default" },
            title: ORCHESTRATOR_TITLE,
            prompt: ORCHESTRATOR_BOOT_PROMPT,
            // Pinned, so the chat keeps a fixed place at the top of bb's thread list.
            pinned: true,
            permissionMode,
            ...profile,
            pluginMetadata: { role: ROLE_ORCHESTRATOR },
          }),
      });
      return thread.id;
    } catch (cause) {
      const hinted = withOrchestratorProfileHint(cause, profile);
      this.bb.log.error(
        withFields("orchestrator spawn failed", {
          projectId,
          ceiling,
          ...profile,
          cause: String(hinted),
        }),
      );
      throw hinted;
    }
  }
}

export { Orchestrator };
