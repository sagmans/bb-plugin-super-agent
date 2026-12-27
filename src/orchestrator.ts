/**
 * Owns per-task hidden Super Agent orchestrator sessions: creating sessions
 * from the bare draft composer, syncing archive/unarchive and deletion events,
 * routing scoped notices via NoticeOutbox, and running idle context hygiene.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { RetryPolicy } from "./backoff.ts";
import { reasonOf } from "./bb-errors.ts";
import { MAX_MESSAGE_LENGTH } from "./constants.ts";
import { withFields } from "./log.ts";
import { type NoticeMode, NoticeOutbox } from "./notice-outbox.ts";
import {
  type ContextAction,
  type ContextPolicy,
  OrchestratorContext,
  type OrchestratorContextView,
} from "./orchestrator-context.ts";
import {
  archiveOwnOrchestratorSession,
  archiveSessionInBb,
  chatProjectIdOf,
  concealLegacyOrchestratorSession,
  findOrCreateSession,
  type OrchestratorLifecycleDeps,
  spawnAndRegisterSession,
  unarchiveSessionInBb,
} from "./orchestrator-lifecycle.ts";
import { SpawnGate } from "./orchestrator-spawn.ts";
import type { PermissionMode } from "./permission-modes.ts";
import { type SessionAttachment, withoutKeyInLabels } from "./session-attachments.ts";
import { deriveSessionTitle, type SuperAgentSession } from "./session-model.ts";
import { SupervisorError } from "./supervisor-error.ts";
import type { Ticket } from "./ticket-model.ts";
import type { TicketStore } from "./tickets.ts";
import { withoutKey } from "./untrusted.ts";
import type { WorkerProfile } from "./worker-profile.ts";

/** What the plugin entry decides for the orchestrator. */
interface OrchestratorSettings {
  /** How often, and how far apart, a notice is tried. */
  noticeRetry: RetryPolicy;
  /** Burst window for coalescing rapid worker completions into one digest. */
  noticeCoalesceMs: number;
  /** Delivery mode read on each notice, because settings can change live. */
  noticeMode: () => NoticeMode;
  /** Maximum permission mode a new Super Agent thread may start with; read per spawn. */
  permissionCeiling: () => PermissionMode;
  projectId: () => string;
  /** Validated execution profile carrying an explicit provider for new Super Agent threads. */
  profile: () => WorkerProfile;
  /** Automatic idle context maintenance settings. */
  contextPolicy: () => ContextPolicy;
  contextResetPercent: () => number;
  contextCooldownMs?: number;
}

class Orchestrator {
  private readonly bb: BbPluginApi;
  private readonly store: TicketStore;
  private readonly permissionCeiling: () => PermissionMode;
  private readonly projectId: () => string;
  private readonly profile: () => WorkerProfile;
  private readonly noticeMode: () => NoticeMode;
  private readonly outbox: NoticeOutbox;
  private readonly context: OrchestratorContext;
  private readonly spawnGate = new SpawnGate();
  /** Sessions currently mid-archive so notices cannot slip through while KV persistence runs. */
  private readonly archivingThreads = new Set<string>();
  private ensuring: Promise<string> | null = null;

  constructor(bb: BbPluginApi, store: TicketStore, settings: OrchestratorSettings) {
    this.bb = bb;
    this.store = store;
    this.permissionCeiling = settings.permissionCeiling;
    this.projectId = settings.projectId;
    this.profile = settings.profile;
    this.noticeMode = settings.noticeMode;
    this.outbox = new NoticeOutbox(bb, store, {
      retry: settings.noticeRetry,
      coalesceMs: settings.noticeCoalesceMs,
      mode: settings.noticeMode,
      isSessionDeliverable: (threadId) =>
        !(this.archivingThreads.has(threadId) || this.spawnGate.isRevokedThread(threadId)) &&
        (this.store.isActiveSession(threadId) || this.spawnGate.isInFlight(threadId)),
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

  /** Drops pending timers and transient spawn leases when bb unloads the plugin. */
  dispose(): void {
    this.outbox.dispose();
    this.spawnGate.clear();
    this.archivingThreads.clear();
  }

  /**
   * Authoritative check for orchestrator tool execution: accepts registered
   * sessions in the server-side store plus threads currently holding an active
   * in-flight spawn lease, always excluding revoked in-flight thread ids.
   */
  isAuthorizedThread(threadId: string): boolean {
    if (this.spawnGate.isRevokedThread(threadId)) {
      return false;
    }
    return this.store.isOrchestratorThread(threadId) || this.spawnGate.isInFlight(threadId);
  }

  /**
   * Authorizes `bb.agents.configure` for an orchestrator turn. Known sessions
   * pass at once; a brand-new session whose `threads.spawn` has not yet
   * resolved must present the matching unforgeable `spawnNonce` and cannot be
   * an active worker thread.
   */
  authorizeConfigure(threadId: string, pluginMetadata: Record<string, unknown>): boolean {
    if (this.isAuthorizedThread(threadId)) {
      return true;
    }
    if (this.store.openTicketByWorker(threadId) !== undefined) {
      return false;
    }
    return this.spawnGate.claim(threadId, pluginMetadata.spawnNonce);
  }

  /**
   * Creates a new hidden Super Agent session directly from the user's opening
   * prompt and any files uploaded for it, using the configured Super Agent
   * profile and permission ceiling.
   */
  async createSession(
    rawPrompt: string,
    attachments: readonly SessionAttachment[] = [],
  ): Promise<SuperAgentSession> {
    const trimmed = rawPrompt.trim();
    if (trimmed === "") {
      throw new SupervisorError("Enter a prompt to start a Super Agent thread.");
    }
    if (trimmed.length > MAX_MESSAGE_LENGTH) {
      throw new SupervisorError(
        `Prompt exceeds the maximum length of ${MAX_MESSAGE_LENGTH} characters.`,
      );
    }
    const prompt = withoutKey(trimmed, this.store.noticeKey);
    const title = deriveSessionTitle(prompt);
    const projectId = await chatProjectIdOf(this.lifecycleDeps());
    const session = await spawnAndRegisterSession(this.lifecycleDeps(), {
      projectId,
      title,
      prompt,
      attachments: withoutKeyInLabels(attachments, this.store.noticeKey),
    });
    this.bb.log.info(
      withFields("super agent session created", {
        threadId: session.threadId,
        attachments: attachments.length,
      }),
    );
    return session;
  }

  /**
   * Backward-compatible entry point returning the latest live active Super
   * Agent thread, spawning one hidden session only when none survives.
   */
  ensure(): Promise<string> {
    this.ensuring ??= findOrCreateSession(this.lifecycleDeps()).finally(() => {
      this.ensuring = null;
    });
    return this.ensuring;
  }

  /** Manually archives a Super Agent thread in bb first so transient errors keep notices intact. */
  async archiveSession(threadId: string): Promise<void> {
    await archiveSessionInBb(this.lifecycleDeps(), threadId);
  }

  /**
   * A Super Agent thread archives itself, after a close left it with no
   * open ticket. The thread judges whether anything else is pending; this
   * is the part that judgment cannot override: a thread that still
   * answers for an open ticket stays active, because an archived thread
   * gets no notices. The caller passes the id of the calling thread, so
   * no thread can archive another. The user's own archive (button,
   * shortcut, CLI) does not come through here and keeps its free choice.
   */
  archiveOwnSession(threadId: string): Promise<void> {
    return archiveOwnOrchestratorSession(this.lifecycleDeps(), threadId);
  }

  /**
   * A ticket opened (a resume, a dispatch) whose Super Agent thread is
   * archived. The thread comes back, or the result of that work would
   * reach nobody: an archived thread gets no notices. A thread that
   * cannot come back (deleted, or bb refuses) must not fail the caller,
   * whose ticket already exists; it stays visible in the Triage Inbox.
   */
  async reviveSession(threadId: string): Promise<void> {
    const session = this.store.session(threadId);
    if (session === undefined || this.store.isActiveSession(threadId)) {
      return;
    }
    try {
      await this.unarchiveSession(threadId);
    } catch (cause) {
      this.bb.log.warn(
        withFields("super agent session not restored for an opened ticket", {
          threadId,
          cause: reasonOf(cause),
        }),
      );
    }
  }

  /** Restores an archived Super Agent thread in bb and returns it to the Active list. */
  unarchiveSession(threadId: string): Promise<void> {
    return unarchiveSessionInBb(this.lifecycleDeps(), threadId);
  }

  /**
   * Keeps the pre-upgrade chat out of bb's main thread list. It was a visible,
   * pinned thread, and migration only records it as a session, so without this
   * it stays a global pinned "Super Agent" thread. Sessions this plugin spawns
   * start hidden and unpinned, so only the legacy one can need it. Runs on
   * load; a failure is logged and retried on the next load.
   */
  concealLegacySession(): Promise<void> {
    return concealLegacyOrchestratorSession(this.lifecycleDeps());
  }

  /** Tracks when a Super Agent thread begins a turn and bumps its recency (auto-unarchiving on follow-up). */
  async onActive(threadId: string): Promise<void> {
    if (!this.isAuthorizedThread(threadId)) {
      return;
    }
    this.outbox.setOrchestratorActive(threadId, true);
    if (this.store.session(threadId) !== undefined) {
      await this.store.touchSession(threadId);
    }
  }

  /** Releases buffered notices for an active idle Super Agent thread and checks idle context hygiene. */
  async onIdle(threadId: string): Promise<void> {
    if (!(this.store.isActiveSession(threadId) || this.spawnGate.isInFlight(threadId))) {
      return;
    }
    this.outbox.setOrchestratorActive(threadId, false);
    await this.context.maintainIfNeeded(threadId);
  }

  /** Syncs a host-initiated or manual archive for a Super Agent thread. */
  async onArchived(threadId: string): Promise<void> {
    if (this.store.session(threadId) === undefined) {
      return;
    }
    this.archivingThreads.add(threadId);
    this.outbox.clearThread(threadId);
    this.context.forget(threadId);
    try {
      await this.store.archiveSession(threadId);
    } finally {
      this.archivingThreads.delete(threadId);
    }
  }

  /** Syncs a host-initiated unarchive or Undo event for a Super Agent thread. */
  async onUnarchived(threadId: string): Promise<void> {
    if (this.store.session(threadId) === undefined) {
      return;
    }
    await this.store.unarchiveSession(threadId);
  }

  /** Drops a deleted Super Agent thread immediately so it loses all tool authority. */
  async onDeleted(threadId: string): Promise<void> {
    const revokedInFlight = this.spawnGate.revoke(threadId);
    if (this.store.session(threadId) === undefined && !revokedInFlight) {
      return;
    }
    this.outbox.clearThread(threadId);
    this.context.forget(threadId);
    await this.store.removeSession(threadId);
  }

  /** Queues one ticket notice through the per-session coalescing outbox. */
  notify(ticket: Ticket, note: string | null): Promise<void> {
    return this.outbox.enqueue(ticket, note);
  }

  /**
   * Tells a ticket's Super Agent thread that the user closed its last
   * open ticket, so the thread can decide to archive itself. The outbox
   * sends nothing when the thread has an open ticket at delivery.
   */
  notifyIfIdle(ticket: Ticket, note: string): Promise<void> {
    return this.outbox.enqueueIfIdle(ticket, note);
  }

  /** Reads token usage only for a registered Super Agent thread (defaulting to latest active). */
  readContext(threadId?: string): Promise<OrchestratorContextView | null> {
    const targetId = threadId ?? this.store.orchestratorThreadId;
    if (targetId !== null && !this.store.isOrchestratorThread(targetId)) {
      return Promise.resolve(null);
    }
    return this.context.read(targetId);
  }

  /** Runs an explicit compact or clear request on a registered Super Agent thread, returning its id. */
  async applyContextAction(action: ContextAction, threadId?: string): Promise<string> {
    const targetId = threadId ?? this.store.orchestratorThreadId;
    if (targetId === null) {
      throw new SupervisorError("No Super Agent thread exists yet.");
    }
    if (!this.store.isOrchestratorThread(targetId)) {
      throw new SupervisorError("Super Agent thread not found.");
    }
    await this.context.apply(targetId, action);
    return targetId;
  }

  private lifecycleDeps(): OrchestratorLifecycleDeps {
    return {
      bb: this.bb,
      store: this.store,
      spawnGate: this.spawnGate,
      permissionCeiling: this.permissionCeiling,
      projectId: this.projectId,
      profile: this.profile,
      onArchived: (threadId) => this.onArchived(threadId),
      onUnarchived: (threadId) => this.onUnarchived(threadId),
      onDeleted: (threadId) => this.onDeleted(threadId),
    };
  }
}

export { Orchestrator };
