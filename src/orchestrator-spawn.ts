/**
 * In-flight spawn authorization gate and bb thread starter for hidden Super
 * Agent sessions.
 *
 * Isolates two tricky startup concerns from `orchestrator.ts`:
 * 1. `SpawnGate` binds each in-flight spawn's unforgeable `spawnNonce` to the
 *    first claiming thread id and tracks in-flight deletions so a deleted
 *    thread can never re-claim its nonce or be resurrected when `spawn` resolves.
 * 2. `spawnHiddenSession` starts a hidden thread within the permission ceiling
 *    and attaches actionable profile hints on bb refusals.
 */

import { randomBytes } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isRequestRefused, reasonOf } from "./bb-errors.ts";
import {
  ORCHESTRATOR_MODE_SETTING_LABEL,
  ROLE_ORCHESTRATOR,
  SESSION_VISIBILITY_HIDDEN,
  SPAWN_NONCE_BYTES,
} from "./constants.ts";
import { withFields } from "./log.ts";
import { type PermissionMode, startWithin } from "./permission-modes.ts";
import { type SessionAttachment, type SpawnArgs, sessionInput } from "./session-attachments.ts";
import { SupervisorError } from "./supervisor-error.ts";
import { describeProfile, type WorkerProfile } from "./worker-profile.ts";

/** Single source of truth for one in-flight spawn nonce. */
interface SpawnLease {
  threadId: string | null;
  revoked: boolean;
}

/**
 * Authorizes a newly spawned Super Agent thread during the window between
 * `bb.sdk.threads.spawn` starting and returning a thread id, while failing
 * closed if the thread is deleted before registration completes.
 */
class SpawnGate {
  private readonly leases = new Map<string, SpawnLease>();
  private readonly revokedDuringSpawn = new Set<string>();

  /** Allocates a fresh unforgeable nonce before calling `threads.spawn`. */
  begin(): string {
    const nonce = randomBytes(SPAWN_NONCE_BYTES).toString("hex");
    this.leases.set(nonce, { threadId: null, revoked: false });
    return nonce;
  }

  /** True when `threadId` currently holds an active, unrevoked in-flight lease. */
  isInFlight(threadId: string): boolean {
    if (this.revokedDuringSpawn.has(threadId)) {
      return false;
    }
    for (const lease of this.leases.values()) {
      if (!lease.revoked && lease.threadId === threadId) {
        return true;
      }
    }
    return false;
  }

  /**
   * Attempts to authorize an unregistered thread using its `spawnNonce`.
   * Binds the nonce to the first claiming thread id and refuses any second
   * thread or revoked thread id.
   */
  claim(threadId: string, nonce: unknown): boolean {
    if (typeof nonce !== "string" || this.revokedDuringSpawn.has(threadId)) {
      return false;
    }
    const lease = this.leases.get(nonce);
    if (lease === undefined || lease.revoked) {
      return false;
    }
    if (lease.threadId !== null && lease.threadId !== threadId) {
      return false;
    }
    lease.threadId = threadId;
    return true;
  }

  /** Permanently revokes any in-flight authority for a deleted thread id. */
  revoke(threadId: string): boolean {
    let matched = false;
    for (const lease of this.leases.values()) {
      if (lease.threadId === threadId) {
        lease.revoked = true;
        matched = true;
      }
    }
    if (this.leases.size > 0) {
      this.revokedDuringSpawn.add(threadId);
    }
    return matched;
  }

  /** True when `threadId` was revoked during an active spawn window. */
  isRevokedThread(threadId: string): boolean {
    return this.revokedDuringSpawn.has(threadId);
  }

  /** True when `threadId` or its spawn lease was revoked while starting. */
  isRevoked(nonce: string, threadId: string): boolean {
    return this.leases.get(nonce)?.revoked === true || this.revokedDuringSpawn.has(threadId);
  }

  /** Releases a spawn lease once `threads.spawn` and registration settle. */
  finish(nonce: string, resolvedThreadId?: string): void {
    this.leases.delete(nonce);
    if (resolvedThreadId !== undefined) {
      this.revokedDuringSpawn.delete(resolvedThreadId);
    }
    if (this.leases.size === 0) {
      this.revokedDuringSpawn.clear();
    }
  }

  /** Drops all transient leases on plugin dispose. */
  clear(): void {
    this.leases.clear();
    this.revokedDuringSpawn.clear();
  }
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

/** Arguments needed to spawn one hidden Super Agent session thread. */
interface HiddenSpawnArgs {
  bb: BbPluginApi;
  projectId: string;
  title: string;
  prompt: string;
  /** Files uploaded for the opening prompt; empty keeps the plain-text spawn. */
  attachments: readonly SessionAttachment[];
  spawnNonce: string;
  ceiling: PermissionMode;
  profile: WorkerProfile;
}

/**
 * A text-only opening prompt goes as a plain `prompt`, the form the boot
 * thread and the CLI have always sent; only files need structured `input`.
 */
function openingMessage(
  prompt: string,
  attachments: readonly SessionAttachment[],
): { prompt: string; input?: never } | { input: NonNullable<SpawnArgs["input"]>; prompt?: never } {
  return attachments.length === 0 ? { prompt } : { input: sessionInput(prompt, attachments) };
}

/** Starts a hidden Super Agent thread with its configured permission ceiling and profile. */
async function spawnHiddenSession(args: HiddenSpawnArgs): Promise<string> {
  try {
    const thread = await startWithin({
      ceiling: args.ceiling,
      subject: "the Super Agent chat",
      settingLabel: ORCHESTRATOR_MODE_SETTING_LABEL,
      log: args.bb.log,
      fields: { projectId: args.projectId, ...args.profile },
      start: (permissionMode) =>
        args.bb.sdk.threads.spawn({
          projectId: args.projectId,
          environment: { type: "project-default" },
          // Hidden from bb's main thread list; managed inside the Super Agent workspace.
          visibility: SESSION_VISIBILITY_HIDDEN,
          title: args.title,
          ...openingMessage(args.prompt, args.attachments),
          permissionMode,
          ...args.profile,
          pluginMetadata: { role: ROLE_ORCHESTRATOR, spawnNonce: args.spawnNonce },
        }),
    });
    return thread.id;
  } catch (cause) {
    const hinted = withOrchestratorProfileHint(cause, args.profile);
    args.bb.log.error(
      withFields("orchestrator spawn failed", {
        projectId: args.projectId,
        ceiling: args.ceiling,
        ...args.profile,
        cause: String(hinted),
      }),
    );
    throw hinted;
  }
}

export { SpawnGate, spawnHiddenSession };
