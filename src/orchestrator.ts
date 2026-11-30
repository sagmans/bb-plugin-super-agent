/**
 * Owns per-task hidden Super Agent orchestrator sessions: creating sessions
 * from the bare draft composer, syncing archive/unarchive and deletion events,
 * routing scoped notices via NoticeOutbox, and running idle context hygiene.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { RetryPolicy } from "./backoff.ts";
import { isThreadGone, reasonOf } from "./bb-errors.ts";
import {
  ARCHIVE_NOT_ACTIVE_TEXT,
  ARCHIVE_THREAD_GONE_TEXT,
  archiveRefusedText,
  archiveRevertFailedText,
  LEGACY_CONCEAL_CHECKED_LOG,
  MAX_MESSAGE_LENGTH,
  ORCHESTRATOR_BOOT_PROMPT,
  ORCHESTRATOR_TITLE,
  SESSION_VISIBILITY_HIDDEN,
} from "./constants.ts";
import { withFields } from "./log.ts";
import { type NoticeMode, NoticeOutbox } from "./notice-outbox.ts";
import {
  type ContextAction,
  type ContextPolicy,
  OrchestratorContext,
  type OrchestratorContextView,
} from "./orchestrator-context.ts";
import { SpawnGate, spawnHiddenSession } from "./orchestrator-spawn.ts";
import type { PermissionMode } from "./permission-modes.ts";
import { personalProjectOf } from "./personal-project.ts";
import { type SessionAttachment, withoutKeyInLabels } from "./session-attachments.ts";
import { deriveSessionTitle, type SuperAgentSession } from "./session-model.ts";
import { SupervisorError } from "./supervisor-error.ts";
import { type Ticket, ticketLabel } from "./ticket-model.ts";
import type { TicketStore } from "./tickets.ts";
import { withoutKey } from "./untrusted.ts";
import type { WorkerProfile } from "./worker-profile.ts";

/** A thread as bb's SDK returns it; the SDK does not export this type by name. */
type BbThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;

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
  /** Validated execution profile carrying an explicit allowed provider for new Super Agent threads. */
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
    const projectId = await this.personalProjectId();
    const session = await this.spawnAndRegister({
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
    this.ensuring ??= this.findOrCreate().finally(() => {
      this.ensuring = null;
    });
    return this.ensuring;
  }

  /** Manually archives a Super Agent thread in bb first so transient errors keep notices intact. */
  async archiveSession(threadId: string): Promise<void> {
    await this.archiveInBb(threadId);
  }

  /** `archiveSession`, and whether bb still had the thread; a gone thread loses its session instead. */
  private async archiveInBb(threadId: string): Promise<"archived" | "gone"> {
    if (this.store.session(threadId) === undefined) {
      throw new SupervisorError("Super Agent thread not found.");
    }
    try {
      await this.bb.sdk.threads.archive({ threadId });
    } catch (cause) {
      if (isThreadGone(cause)) {
        await this.onDeleted(threadId);
        return "gone";
      }
      throw new SupervisorError(`Could not archive Super Agent thread: ${reasonOf(cause)}`, {
        cause,
      });
    }
    await this.onArchived(threadId);
    this.bb.log.info(withFields("super agent session archived", { threadId }));
    return "archived";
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
  async archiveOwnSession(threadId: string): Promise<void> {
    if (!this.store.isActiveSession(threadId)) {
      throw new SupervisorError(ARCHIVE_NOT_ACTIVE_TEXT);
    }
    this.refuseArchiveWithOpenTickets(threadId, "before");
    if ((await this.archiveInBb(threadId)) === "gone") {
      throw new SupervisorError(ARCHIVE_THREAD_GONE_TEXT);
    }
    try {
      // bb's archive takes time, and a ticket can open in it (a resume
      // from the inbox, a dispatch in the same turn). One that opens
      // later brings the thread back itself, through `reviveSession`.
      this.refuseArchiveWithOpenTickets(threadId, "after");
    } catch (refusal) {
      await this.revertOwnArchive(threadId);
      throw refusal;
    }
    this.bb.log.info(withFields("super agent session archived itself", { threadId }));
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
  async unarchiveSession(threadId: string): Promise<void> {
    if (this.store.session(threadId) === undefined) {
      throw new SupervisorError("Super Agent thread not found.");
    }
    try {
      await this.bb.sdk.threads.unarchive({ threadId });
    } catch (cause) {
      if (isThreadGone(cause)) {
        await this.onDeleted(threadId);
        throw new SupervisorError("That Super Agent thread was deleted.", { cause });
      }
      throw new SupervisorError(`Could not unarchive Super Agent thread: ${reasonOf(cause)}`, {
        cause,
      });
    }
    await this.onUnarchived(threadId);
    this.bb.log.info(withFields("super agent session unarchived", { threadId }));
  }

  /**
   * Keeps the pre-upgrade chat out of bb's main thread list. It was a visible,
   * pinned thread, and migration only records it as a session, so without this
   * it stays a global pinned "Super Agent" thread. Sessions this plugin spawns
   * start hidden and unpinned, so only the legacy one can need it. Runs on
   * load; a failure is logged and retried on the next load.
   */
  async concealLegacySession(): Promise<void> {
    const threadId = this.store.legacySessionId();
    if (threadId === null) {
      return;
    }
    try {
      const thread = await this.liveThreadOrDrop(threadId);
      if (thread === null) {
        return;
      }
      const wasVisible = thread.visibility !== SESSION_VISIBILITY_HIDDEN;
      const wasPinned = thread.pinnedAt !== null;
      if (wasPinned) {
        await this.bb.sdk.threads.unpin({ threadId });
      }
      if (wasVisible) {
        await this.bb.sdk.threads.update({ threadId, visibility: SESSION_VISIBILITY_HIDDEN });
      }
      // Logged even with nothing to change: one line per load is the record that the check ran.
      this.bb.log.info(withFields(LEGACY_CONCEAL_CHECKED_LOG, { threadId, wasVisible, wasPinned }));
    } catch (cause) {
      this.bb.log.warn(
        withFields("legacy super agent session conceal failed", {
          threadId,
          cause: reasonOf(cause),
        }),
      );
    }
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

  /**
   * Takes back a self-archive that a newly opened ticket made wrong. When
   * bb refuses, the thread stays archived with an open ticket, the one
   * state the safety rule exists to prevent; nothing here can repair it,
   * so the failure names that state for the log and for the user.
   */
  private async revertOwnArchive(threadId: string): Promise<void> {
    try {
      await this.unarchiveSession(threadId);
    } catch (cause) {
      const open = this.store.openTicketsOwnedBy(threadId);
      this.bb.log.error(
        withFields("super agent self-archive not reverted", {
          threadId,
          open: open.map((ticket) => ticket.id).join(","),
          cause: reasonOf(cause),
        }),
      );
      throw new SupervisorError(
        archiveRevertFailedText(open.map(ticketLabel).join(", "), reasonOf(cause)),
        { cause },
      );
    }
  }

  /** The safety check of `archiveOwnSession`; `phase` tells the two checks apart in the log. */
  private refuseArchiveWithOpenTickets(threadId: string, phase: "before" | "after"): void {
    const open = this.store.openTicketsOwnedBy(threadId);
    if (open.length === 0) {
      return;
    }
    this.bb.log.warn(
      withFields("super agent self-archive refused: open tickets", {
        threadId,
        phase,
        open: open.map((ticket) => ticket.id).join(","),
      }),
    );
    throw new SupervisorError(archiveRefusedText(open.map(ticketLabel).join(", ")));
  }

  private async personalProjectId(): Promise<string> {
    const projects = await this.bb.sdk.projects.list({ includePersonal: true });
    const personal = personalProjectOf(projects);
    if (personal === undefined) {
      throw new SupervisorError("bb has no personal project to hold the Super Agent thread.");
    }
    return personal;
  }

  /** Walks surviving active sessions before spawning a fallback hidden orchestrator thread. */
  private async findOrCreate(): Promise<string> {
    const visited = new Set<string>();
    let candidate = this.store.orchestratorThreadId;
    while (candidate !== null && !visited.has(candidate)) {
      visited.add(candidate);
      // biome-ignore lint/performance/noAwaitInLoops: probe active candidates sequentially so a live session returns immediately.
      if (await this.syncLiveCandidate(candidate)) {
        return candidate;
      }
      candidate = this.store.orchestratorThreadId;
    }
    const projectId = await this.personalProjectId();
    const session = await this.spawnAndRegister({
      projectId,
      title: ORCHESTRATOR_TITLE,
      prompt: ORCHESTRATOR_BOOT_PROMPT,
      attachments: [],
    });
    this.bb.log.info(withFields("orchestrator created", { threadId: session.threadId }));
    return session.threadId;
  }

  /** Verifies one stored active session against bb, reconciling archived or deleted drift. */
  private async syncLiveCandidate(threadId: string): Promise<boolean> {
    try {
      const thread = await this.liveThreadOrDrop(threadId);
      if (thread === null) {
        return false;
      }
      if (thread.archivedAt === null) {
        return true;
      }
      await this.onArchived(threadId);
      return false;
    } catch (cause) {
      // A refusal lets the caller retry; a failed lookup or reconcile write never orphans history.
      throw new SupervisorError("Could not look up the Super Agent thread. Try again.", { cause });
    }
  }

  /**
   * Reads a stored session's bb thread, dropping the session when bb deleted
   * it or no longer has it. Returns null in that case. Other failures throw so
   * a transient error never orphans history.
   */
  private async liveThreadOrDrop(threadId: string): Promise<BbThread | null> {
    try {
      const thread = await this.bb.sdk.threads.get({ threadId });
      if (thread.deletedAt === null) {
        return thread;
      }
    } catch (cause) {
      if (!isThreadGone(cause)) {
        throw cause;
      }
      this.bb.log.warn(withFields("super agent thread is gone; dropping it", { threadId }));
    }
    await this.onDeleted(threadId);
    return null;
  }

  /**
   * Spawns a hidden Super Agent thread under a fresh per-spawn nonce, keeps
   * the lease alive across registration so first-turn tool calls never race,
   * and refuses to register any thread revoked while starting.
   */
  private async spawnAndRegister(args: {
    projectId: string;
    title: string;
    prompt: string;
    attachments: readonly SessionAttachment[];
  }): Promise<SuperAgentSession> {
    const nonce = this.spawnGate.begin();
    let resolvedThreadId: string | undefined;
    try {
      const threadId = await spawnHiddenSession({
        bb: this.bb,
        projectId: args.projectId,
        title: args.title,
        prompt: args.prompt,
        attachments: args.attachments,
        spawnNonce: nonce,
        ceiling: this.permissionCeiling(),
        profile: this.profile(),
      });
      resolvedThreadId = threadId;
      const revoked = () => this.spawnGate.isRevoked(nonce, threadId);
      const session = await this.store.registerSession({ threadId, title: args.title }, revoked);
      if (session === undefined) {
        throw new SupervisorError("Super Agent thread was deleted while starting.");
      }
      // Re-check after KV persistence in case `thread.deleted` arrived mid-write.
      if (revoked()) {
        await this.store.removeSession(threadId);
        throw new SupervisorError("Super Agent thread was deleted while starting.");
      }
      return session;
    } finally {
      this.spawnGate.finish(nonce, resolvedThreadId);
    }
  }
}

export { Orchestrator };
