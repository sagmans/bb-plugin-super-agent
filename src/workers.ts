/**
 * Where a worker thread runs, how it starts, how it is let go, and how it
 * is brought back.
 * Kept apart from the supervisor so the ticket flow reads without bb
 * workspace details.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isRequestRefused, isThreadGone, reasonOf } from "./bb-errors.ts";
import {
  ROLE_WORKER,
  THREAD_STATUS_IDLE,
  WORKER_MODE_SETTING_LABEL,
  WORKSPACE_MANAGED_WORKTREE,
  WORKSPACE_RESTORE_TIMEOUT_MS,
  WORKSPACE_UNMANAGED,
} from "./constants.ts";
import { withFields } from "./log.ts";
import { type PermissionMode, startWithin } from "./permission-modes.ts";
import { defaultSource } from "./projects.ts";
import { workerPrompt } from "./prompts.ts";
import { SupervisorError } from "./supervisor-error.ts";
import { type Ticket, workerThreadTitle } from "./ticket-model.ts";
import { describeProfile, type WorkerProfile } from "./worker-profile.ts";

/** What the settings decide for one worker start. */
interface WorkerStart {
  /** The most access the worker may start with. */
  ceiling: PermissionMode;
  /** What the worker runs on; an empty profile leaves every choice to bb. */
  profile: WorkerProfile;
}

/**
 * Every worker runs on the machine that holds its project's checkout. bb
 * refuses a host environment without a `hostId` for any workspace except
 * the personal one, though the SDK type marks it optional (ticket T-4 hit
 * this), so the host always comes from the project's default source.
 *
 * Git projects get an isolated worktree so parallel tickets cannot collide.
 * Other folders run in place: bb's project default needs a git branch and
 * refuses a plain folder (seen while dogfooding), but an unmanaged
 * workspace at the project's own path does not.
 */
async function environmentFor(bb: BbPluginApi, ticket: Ticket) {
  const project = await bb.sdk.projects.get({ projectId: ticket.projectId });
  const source = defaultSource(project);
  if (source === undefined || source.type !== "local_path") {
    throw new SupervisorError(`Project ${project.name} has no local folder to run a worker in.`);
  }
  const workspace = ticket.useWorktree
    ? ({ type: WORKSPACE_MANAGED_WORKTREE, baseBranch: { kind: "default" } } as const)
    : ({ type: WORKSPACE_UNMANAGED, path: source.path } as const);
  return { type: "host", hostId: source.hostId, workspace } as const;
}

/**
 * Starts the worker thread of a ticket: a regular thread, so the user
 * finds it in bb's thread list under its project, with bb's own status
 * and approval prompts. It has no parent: bb would nest it under the
 * Super Agent chat and send its own reports there, beside the plugin's
 * short notices. With no parent it would also take the mode its project
 * last used, which can be `full`, so the mode is always named, and never
 * wider than `ceiling`.
 *
 * The profile is named for a like reason: with none, the worker runs on
 * the provider and model that bb remembers, which the user did not choose
 * for this work (ticket T-18 ran on a free model and hit its rate limit).
 */
async function startWorker(bb: BbPluginApi, ticket: Ticket, { ceiling, profile }: WorkerStart) {
  const environment = await environmentFor(bb, ticket);
  try {
    return await startWithin({
      ceiling,
      subject: "the worker",
      settingLabel: WORKER_MODE_SETTING_LABEL,
      log: bb.log,
      fields: { ticketId: ticket.id, ...profile },
      start: (permissionMode) =>
        bb.sdk.threads.spawn({
          projectId: ticket.projectId,
          environment,
          title: workerThreadTitle(ticket),
          prompt: workerPrompt(ticket),
          permissionMode,
          ...profile,
          pluginMetadata: { role: ROLE_WORKER, ticketId: ticket.id },
        }),
    });
  } catch (cause) {
    throw withProfileHint(cause, profile);
  }
}

/**
 * A refused worker start, with the profile settings named when they are
 * set. bb gives one code for every refused request, so a provider, model
 * or effort that bb does not know reads like a refused permission mode:
 * the failure then names only the mode setting, which cannot end it.
 * Any other failure, and a start with no profile, stays as it is.
 */
function withProfileHint(cause: unknown, profile: WorkerProfile): unknown {
  const named = describeProfile(profile);
  const refused = cause instanceof Error && isRequestRefused(cause.cause);
  if (named === "" || !refused) {
    return cause;
  }
  return new SupervisorError(
    `${reasonOf(cause)} The worker settings name ${named}; bb refuses a value that it does not know in the same way.`,
    { cause },
  );
}

/** Archives and stops a worker so a closed ticket holds no agent process. */
async function releaseWorker(bb: BbPluginApi, threadId: string, ticketId: string): Promise<void> {
  try {
    await bb.sdk.threads.archive({ threadId });
  } catch (cause) {
    bb.log.warn(withFields("worker archive failed", { ticketId, threadId, cause: String(cause) }));
  }
  try {
    await bb.sdk.threads.stop({ threadId });
  } catch (cause) {
    bb.log.warn(withFields("worker stop failed", { ticketId, threadId, cause: String(cause) }));
  }
}

/** Takes a worker thread out of the archive; only a thread that no longer exists fails. */
async function unarchiveWorker(bb: BbPluginApi, threadId: string, ticketId: string): Promise<void> {
  try {
    await bb.sdk.threads.unarchive({ threadId });
  } catch (cause) {
    if (isThreadGone(cause)) {
      throw cause;
    }
    // A thread whose archive had failed is not archived, and bb may refuse
    // to unarchive it. The lookup and the send that follow decide.
    bb.log.warn(
      withFields("worker unarchive failed", { ticketId, threadId, cause: String(cause) }),
    );
  }
}

/**
 * Brings back the worker of a closed ticket that the user resumed, before
 * the message is sent. Release archived it, and bb destroys the managed
 * worktree of an archived thread (seen in real bb: the environment turns
 * `destroyed` and sends fail), so the workspace is restored too. The
 * restore call returns while the thread is still `starting`; the wait for
 * `idle` is what makes the send that follows safe.
 *
 * Returns false when this worker cannot take the message, and the caller
 * then starts a new worker: its thread is gone, or the restore failed or
 * did not finish in time. A failed restore cannot be told from a lost
 * workspace, so it always replaces the worker, which is released again
 * first. A failed lookup of the thread, before the restore, is temporary:
 * it throws, so the user can send the message again.
 */
async function reviveWorker(bb: BbPluginApi, threadId: string, ticketId: string): Promise<boolean> {
  try {
    await unarchiveWorker(bb, threadId, ticketId);
    const thread = await bb.sdk.threads.get({ threadId });
    if (thread.deletedAt !== null) {
      return false;
    }
    if (!thread.canRestoreEnvironment) {
      return true;
    }
  } catch (cause) {
    if (isThreadGone(cause)) {
      return false;
    }
    throw cause;
  }
  const started = Date.now();
  try {
    await bb.sdk.threads.restoreEnvironment({ threadId });
    await bb.sdk.threads.wait({
      threadId,
      // bb starts no turn for a restore, so `idle` here means the workspace is ready.
      status: THREAD_STATUS_IDLE,
      timeoutMs: WORKSPACE_RESTORE_TIMEOUT_MS,
    });
    return true;
  } catch (cause) {
    bb.log.warn(
      withFields("worker workspace restore failed; a new worker replaces it", {
        ticketId,
        threadId,
        elapsedMs: Date.now() - started,
        cause: String(cause),
      }),
    );
    await releaseWorker(bb, threadId, ticketId);
    return false;
  }
}

/** Reads a worker's latest assistant message so a missed turn end still shows what it said. */
async function workerFinalWords(bb: BbPluginApi, threadId: string): Promise<string | null> {
  try {
    return (await bb.sdk.threads.output({ threadId })).output;
  } catch (cause) {
    bb.log.warn(withFields("worker output lookup failed", { threadId, cause: String(cause) }));
    return null;
  }
}

export { releaseWorker, reviveWorker, startWorker, workerFinalWords };
