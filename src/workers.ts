/**
 * Where a worker thread runs and how it is let go. Kept apart from the
 * supervisor so the ticket flow reads without bb workspace details.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { WORKSPACE_MANAGED_WORKTREE, WORKSPACE_UNMANAGED } from "./constants.ts";
import { withFields } from "./log.ts";
import { defaultSource } from "./projects.ts";
import { SupervisorError } from "./supervisor-error.ts";
import type { Ticket } from "./ticket-model.ts";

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

export { environmentFor, releaseWorker };
