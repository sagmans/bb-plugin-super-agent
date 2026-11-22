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
  WORKSPACE_RESTORE_TIMEOUT_MS,
  WORKSPACE_UNMANAGED,
} from "./constants.ts";
import { withFields } from "./log.ts";
import { type PermissionMode, startWithin } from "./permission-modes.ts";
import { defaultSource } from "./projects.ts";
import { workerPrompt } from "./prompts.ts";
import { SupervisorError } from "./supervisor-error.ts";
import { type Ticket, workerThreadTitle } from "./ticket-model.ts";
import type { WorkerClones } from "./worker-clones.ts";
import { describeProfile, type WorkerProfile } from "./worker-profile.ts";

/** What the settings decide for one worker start. */
interface WorkerStart {
  /** The most access the worker may start with. */
  ceiling: PermissionMode;
  /** What the worker runs on; an empty profile leaves every choice to bb. */
  profile: WorkerProfile;
  /** Makes the clone of a ticket on a git project. */
  clones: WorkerClones;
}

/** The ticket fields that decide where its worker runs. */
type Placed = Pick<Ticket, "id" | "projectId" | "ownClone">;

/**
 * Every worker runs on the machine that holds its project's checkout. bb
 * refuses a host environment without a `hostId` for any workspace except
 * the personal one, though the SDK type marks it optional (ticket T-4 hit
 * this), so the host always comes from the project's default source.
 *
 * A ticket on a git project runs in its own clone, so parallel tickets
 * cannot collide (see `worker-clones.ts` for why it is no bb worktree).
 * Other folders run in place. Both are unmanaged workspaces: bb's project
 * default needs a git branch and refuses a plain folder (seen while
 * dogfooding), but an unmanaged workspace at a named path does not.
 */
async function environmentFor(bb: BbPluginApi, ticket: Placed, clones: WorkerClones) {
  const source = await projectFolder(bb, ticket.projectId);
  const path = ticket.ownClone
    ? await clones.ensure({ mainPath: source.path, hostId: source.hostId, ticketId: ticket.id })
    : source.path;
  const workspace = { type: WORKSPACE_UNMANAGED, path } as const;
  return { type: "host", hostId: source.hostId, workspace } as const;
}

/** The local folder of a project, on the machine that holds it. */
async function projectFolder(bb: BbPluginApi, projectId: string) {
  const project = await bb.sdk.projects.get({ projectId });
  const source = defaultSource(project);
  if (source === undefined || source.type !== "local_path") {
    throw new SupervisorError(`Project ${project.name} has no local folder to run a worker in.`);
  }
  return source;
}

/**
 * Removes the clone of a ticket that ended, when nothing in it would be
 * lost; the log line is the report. A clone with unpushed work stays for
 * the user. A failure here never fails the close: the ticket is closed
 * either way, and a clone left behind loses nothing.
 */
async function retireClone(bb: BbPluginApi, clones: WorkerClones, ticket: Placed): Promise<void> {
  if (!ticket.ownClone) {
    return;
  }
  try {
    const { path: mainPath } = await projectFolder(bb, ticket.projectId);
    const retired = await clones.retire({ mainPath, ticketId: ticket.id });
    if (retired.kind === "removed") {
      bb.log.info(withFields("worker clone removed", { ticketId: ticket.id, ...retired }));
    } else if (retired.kind === "kept") {
      bb.log.warn(withFields("worker clone kept", { ticketId: ticket.id, ...retired }));
    }
  } catch (cause) {
    bb.log.warn(
      withFields("worker clone check failed; the clone stays", {
        ticketId: ticket.id,
        projectId: ticket.projectId,
        cause: String(cause),
      }),
    );
  }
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
async function startWorker(
  bb: BbPluginApi,
  ticket: Ticket,
  { ceiling, profile, clones }: WorkerStart,
) {
  const environment = await environmentFor(bb, ticket, clones);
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
 * the message is sent. Release archived it, and the close removed a clone
 * with nothing unpushed, so the clone is made again first: the thread then
 * finds its folder, on the newest default branch.
 *
 * bb can also destroy the workspace of an archived thread (seen in real
 * bb with a managed worktree: the environment turns `destroyed` and sends
 * fail), so that workspace is restored too. The restore call returns
 * while the thread is still `starting`; the wait for `idle` is what makes
 * the send that follows safe. A ticket with its own clone is never
 * restored: what bb would bring back is the worktree of a worker from an
 * earlier plugin version, and a new worker in a clone replaces it.
 *
 * Returns false when this worker cannot take the message, and the caller
 * then starts a new worker: its thread is gone, or the restore failed or
 * did not finish in time. A failed restore cannot be told from a lost
 * workspace, so it always replaces the worker, which is released again
 * first. A failed lookup of the thread, before the restore, is temporary:
 * it throws, so the user can send the message again; so does a clone that
 * cannot be made.
 */
async function reviveWorker(
  bb: BbPluginApi,
  clones: WorkerClones,
  ticket: Placed,
  threadId: string,
): Promise<boolean> {
  const ticketId = ticket.id;
  try {
    if (ticket.ownClone) {
      await environmentFor(bb, ticket, clones);
    }
    await unarchiveWorker(bb, threadId, ticketId);
    const thread = await bb.sdk.threads.get({ threadId });
    if (thread.deletedAt !== null) {
      return false;
    }
    if (!thread.canRestoreEnvironment) {
      return true;
    }
    if (ticket.ownClone) {
      await releaseWorker(bb, threadId, ticketId);
      return false;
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

export { releaseWorker, retireClone, reviveWorker, startWorker, workerFinalWords };
