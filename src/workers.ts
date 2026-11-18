/**
 * Where a worker thread runs and how it is let go. Kept apart from the
 * supervisor so the ticket flow reads without bb workspace details.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { THREAD_NOT_FOUND_CODE } from "./constants.ts";
import { withFields } from "./log.ts";
import { defaultSource } from "./projects.ts";
import { SupervisorError } from "./supervisor-error.ts";
import type { Ticket } from "./ticket-model.ts";

/**
 * Whether a thread call failed because the thread is gone. The SDK does not
 * export its HTTP error class, so this reads the error's `code` field,
 * never its message text.
 */
function isThreadGone(cause: unknown): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    (cause as { code?: unknown }).code === THREAD_NOT_FOUND_CODE
  );
}

/**
 * Git projects get an isolated worktree so parallel tickets cannot collide.
 * Other folders run in place: bb's project default needs a git branch and
 * refuses a plain folder (seen while dogfooding), but an unmanaged
 * workspace at the project's own path does not.
 */
async function environmentFor(bb: BbPluginApi, ticket: Ticket) {
  if (ticket.useWorktree) {
    return {
      type: "host",
      workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
    } as const;
  }
  const project = await bb.sdk.projects.get({ projectId: ticket.projectId });
  const source = defaultSource(project);
  if (source === undefined || source.type !== "local_path") {
    throw new SupervisorError(`Project ${project.name} has no local folder to run a worker in.`);
  }
  return {
    type: "host",
    hostId: source.hostId,
    workspace: { type: "unmanaged", path: source.path },
  } as const;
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

export { environmentFor, isThreadGone, releaseWorker };
