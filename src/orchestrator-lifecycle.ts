/**
 * Hidden Super Agent session spawning, lookup, archive/unarchive, and legacy
 * session concealment helpers extracted from `Orchestrator` (`src/orchestrator.ts`).
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isThreadGone, reasonOf } from "./bb-errors.ts";
import {
  ARCHIVE_NOT_ACTIVE_TEXT,
  ARCHIVE_THREAD_GONE_TEXT,
  archiveRefusedText,
  archiveRevertFailedText,
  LEGACY_CONCEAL_CHECKED_LOG,
  ORCHESTRATOR_BOOT_PROMPT,
  ORCHESTRATOR_TITLE,
  SESSION_VISIBILITY_HIDDEN,
} from "./constants.ts";
import { withFields } from "./log.ts";
import { type SpawnGate, spawnHiddenSession } from "./orchestrator-spawn.ts";
import type { PermissionMode } from "./permission-modes.ts";
import { chatProjectOf } from "./personal-project.ts";
import type { SessionAttachment } from "./session-attachments.ts";
import type { SuperAgentSession } from "./session-model.ts";
import { SupervisorError } from "./supervisor-error.ts";
import { ticketLabel } from "./ticket-model.ts";
import type { TicketStore } from "./tickets.ts";
import type { WorkerProfile } from "./worker-profile.ts";

/** A thread as bb's SDK returns it; the SDK does not export this type by name. */
type BbThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;

interface OrchestratorLifecycleDeps {
  bb: BbPluginApi;
  store: TicketStore;
  spawnGate: SpawnGate;
  permissionCeiling: () => PermissionMode;
  profile: () => WorkerProfile;
  /** Project new chats start in; empty for the personal one. */
  projectId: () => string;
  onArchived: (threadId: string) => Promise<void>;
  onUnarchived: (threadId: string) => Promise<void>;
  onDeleted: (threadId: string) => Promise<void>;
}

async function chatProjectIdOf(deps: OrchestratorLifecycleDeps): Promise<string> {
  const projects = await deps.bb.sdk.projects.list({ includePersonal: true });
  const projectId = chatProjectOf(projects, deps.projectId());
  if (projectId === undefined) {
    throw new SupervisorError("bb has no personal project to hold the Super Agent thread.");
  }
  return projectId;
}

/**
 * Reads a stored session's bb thread, dropping the session when bb deleted
 * it or no longer has it. Returns null in that case. Other failures throw so
 * a transient error never orphans history.
 */
async function liveThreadOrDrop(
  deps: OrchestratorLifecycleDeps,
  threadId: string,
): Promise<BbThread | null> {
  try {
    const thread = await deps.bb.sdk.threads.get({ threadId });
    if (thread.deletedAt === null) {
      return thread;
    }
  } catch (cause) {
    if (!isThreadGone(cause)) {
      throw cause;
    }
    deps.bb.log.warn(withFields("super agent thread is gone; dropping it", { threadId }));
  }
  await deps.onDeleted(threadId);
  return null;
}

/**
 * Spawns a hidden Super Agent thread under a fresh per-spawn nonce, keeps
 * the lease alive across registration so first-turn tool calls never race,
 * and refuses to register any thread revoked while starting.
 */
async function spawnAndRegisterSession(
  deps: OrchestratorLifecycleDeps,
  args: {
    projectId: string;
    title: string;
    prompt: string;
    attachments: readonly SessionAttachment[];
  },
): Promise<SuperAgentSession> {
  const nonce = deps.spawnGate.begin();
  let resolvedThreadId: string | undefined;
  try {
    const threadId = await spawnHiddenSession({
      bb: deps.bb,
      projectId: args.projectId,
      title: args.title,
      prompt: args.prompt,
      attachments: args.attachments,
      spawnNonce: nonce,
      ceiling: deps.permissionCeiling(),
      profile: deps.profile(),
    });
    resolvedThreadId = threadId;
    const revoked = () => deps.spawnGate.isRevoked(nonce, threadId);
    const session = await deps.store.registerSession({ threadId, title: args.title }, revoked);
    if (session === undefined) {
      throw new SupervisorError("Super Agent thread was deleted while starting.");
    }
    // Re-check after KV persistence in case `thread.deleted` arrived mid-write.
    if (revoked()) {
      await deps.store.removeSession(threadId);
      throw new SupervisorError("Super Agent thread was deleted while starting.");
    }
    return session;
  } finally {
    deps.spawnGate.finish(nonce, resolvedThreadId);
  }
}

async function syncLiveCandidate(
  deps: OrchestratorLifecycleDeps,
  threadId: string,
): Promise<boolean> {
  try {
    const thread = await liveThreadOrDrop(deps, threadId);
    if (thread === null) {
      return false;
    }
    if (thread.archivedAt === null) {
      return true;
    }
    await deps.onArchived(threadId);
    return false;
  } catch (cause) {
    // A refusal lets the caller retry; a failed lookup or reconcile write never orphans history.
    throw new SupervisorError("Could not look up the Super Agent thread. Try again.", { cause });
  }
}

/** Walks surviving active sessions before spawning a fallback hidden orchestrator thread. */
async function findOrCreateSession(deps: OrchestratorLifecycleDeps): Promise<string> {
  const visited = new Set<string>();
  let candidate = deps.store.orchestratorThreadId;
  while (candidate !== null && !visited.has(candidate)) {
    visited.add(candidate);
    // biome-ignore lint/performance/noAwaitInLoops: probe active candidates sequentially so a live session returns immediately.
    if (await syncLiveCandidate(deps, candidate)) {
      return candidate;
    }
    candidate = deps.store.orchestratorThreadId;
  }
  const projectId = await chatProjectIdOf(deps);
  const session = await spawnAndRegisterSession(deps, {
    projectId,
    title: ORCHESTRATOR_TITLE,
    prompt: ORCHESTRATOR_BOOT_PROMPT,
    attachments: [],
  });
  deps.bb.log.info(withFields("orchestrator created", { threadId: session.threadId }));
  return session.threadId;
}

async function archiveSessionInBb(
  deps: OrchestratorLifecycleDeps,
  threadId: string,
): Promise<"archived" | "gone"> {
  if (deps.store.session(threadId) === undefined) {
    throw new SupervisorError("Super Agent thread not found.");
  }
  try {
    await deps.bb.sdk.threads.archive({ threadId });
  } catch (cause) {
    if (isThreadGone(cause)) {
      await deps.onDeleted(threadId);
      return "gone";
    }
    throw new SupervisorError(`Could not archive Super Agent thread: ${reasonOf(cause)}`, {
      cause,
    });
  }
  await deps.onArchived(threadId);
  deps.bb.log.info(withFields("super agent session archived", { threadId }));
  return "archived";
}

async function unarchiveSessionInBb(
  deps: OrchestratorLifecycleDeps,
  threadId: string,
): Promise<void> {
  if (deps.store.session(threadId) === undefined) {
    throw new SupervisorError("Super Agent thread not found.");
  }
  try {
    await deps.bb.sdk.threads.unarchive({ threadId });
  } catch (cause) {
    if (isThreadGone(cause)) {
      await deps.onDeleted(threadId);
      throw new SupervisorError("That Super Agent thread was deleted.", { cause });
    }
    throw new SupervisorError(`Could not unarchive Super Agent thread: ${reasonOf(cause)}`, {
      cause,
    });
  }
  await deps.onUnarchived(threadId);
  deps.bb.log.info(withFields("super agent session unarchived", { threadId }));
}

function refuseArchiveWithOpenTickets(
  deps: OrchestratorLifecycleDeps,
  threadId: string,
  phase: "before" | "after",
): void {
  const open = deps.store.openTicketsOwnedBy(threadId);
  if (open.length === 0) {
    return;
  }
  deps.bb.log.warn(
    withFields("super agent self-archive refused: open tickets", {
      threadId,
      phase,
      open: open.map((ticket) => ticket.id).join(","),
    }),
  );
  throw new SupervisorError(archiveRefusedText(open.map(ticketLabel).join(", ")));
}

async function revertOwnSessionArchive(
  deps: OrchestratorLifecycleDeps,
  threadId: string,
): Promise<void> {
  try {
    await unarchiveSessionInBb(deps, threadId);
  } catch (cause) {
    const open = deps.store.openTicketsOwnedBy(threadId);
    deps.bb.log.error(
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

async function archiveOwnOrchestratorSession(
  deps: OrchestratorLifecycleDeps,
  threadId: string,
): Promise<void> {
  if (!deps.store.isActiveSession(threadId)) {
    throw new SupervisorError(ARCHIVE_NOT_ACTIVE_TEXT);
  }
  refuseArchiveWithOpenTickets(deps, threadId, "before");
  if ((await archiveSessionInBb(deps, threadId)) === "gone") {
    throw new SupervisorError(ARCHIVE_THREAD_GONE_TEXT);
  }
  try {
    refuseArchiveWithOpenTickets(deps, threadId, "after");
  } catch (refusal) {
    await revertOwnSessionArchive(deps, threadId);
    throw refusal;
  }
  deps.bb.log.info(withFields("super agent session archived itself", { threadId }));
}

async function concealLegacyOrchestratorSession(deps: OrchestratorLifecycleDeps): Promise<void> {
  const threadId = deps.store.legacySessionId();
  if (threadId === null) {
    return;
  }
  try {
    const thread = await liveThreadOrDrop(deps, threadId);
    if (thread === null) {
      return;
    }
    const wasVisible = thread.visibility !== SESSION_VISIBILITY_HIDDEN;
    const wasPinned = thread.pinnedAt !== null;
    if (wasPinned) {
      await deps.bb.sdk.threads.unpin({ threadId });
    }
    if (wasVisible) {
      await deps.bb.sdk.threads.update({ threadId, visibility: SESSION_VISIBILITY_HIDDEN });
    }
    deps.bb.log.info(withFields(LEGACY_CONCEAL_CHECKED_LOG, { threadId, wasVisible, wasPinned }));
  } catch (cause) {
    deps.bb.log.warn(
      withFields("legacy super agent session conceal failed", {
        threadId,
        cause: reasonOf(cause),
      }),
    );
  }
}

export {
  archiveOwnOrchestratorSession,
  archiveSessionInBb,
  chatProjectIdOf,
  concealLegacyOrchestratorSession,
  findOrCreateSession,
  type OrchestratorLifecycleDeps,
  spawnAndRegisterSession,
  unarchiveSessionInBb,
};
