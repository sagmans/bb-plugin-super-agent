/**
 * Where the worker of a ticket runs, from the first start to the close.
 * One owner for the whole life of that folder, so the rule "a ticket on a
 * git project works in its own clone, any other ticket in the project's
 * folder" is written once: `place` before a worker starts, `prepare`
 * and `runsIn` before one wakes, and `release` when the ticket has
 * closed. Call `place`, `prepare` and `release` only inside the ticket's
 * lock, which `WorkerControl` holds: a clone must never be checked or
 * removed while git still makes it.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { WORKSPACE_UNMANAGED } from "./constants.ts";
import { withFields } from "./log.ts";
import { defaultSource } from "./projects.ts";
import { SupervisorError } from "./supervisor-error.ts";
import type { Ticket } from "./ticket-model.ts";
import type { WorkerClones } from "./worker-clones.ts";

/** The ticket fields that decide where its worker runs. */
type Placed = Pick<Ticket, "id" | "projectId" | "ownClone">;

/** The bb environment of a worker: always a named folder on the host of its project. */
interface Placement {
  type: "host";
  hostId: string;
  workspace: { type: typeof WORKSPACE_UNMANAGED; path: string };
}

class TicketWorkspaces {
  private readonly bb: BbPluginApi;
  private readonly clones: WorkerClones;

  constructor(bb: BbPluginApi, clones: WorkerClones) {
    this.bb = bb;
    this.clones = clones;
  }

  /**
   * The environment a worker of the ticket starts in, with its folder
   * made ready. Every worker runs on the machine that holds its project's
   * checkout. bb refuses a host environment without a `hostId` for any
   * workspace except the personal one, though the SDK type marks it
   * optional (ticket T-4 hit this), so the host always comes from the
   * project's default source.
   *
   * A ticket on a git project runs in its own clone, so parallel tickets
   * cannot collide (see `worker-clones.ts` for why it is no bb worktree).
   * Other folders run in place. Both are unmanaged workspaces: bb's
   * project default needs a git branch and refuses a plain folder (seen
   * while dogfooding), but an unmanaged workspace at a named path does not.
   */
  async place(ticket: Placed): Promise<Placement> {
    const source = await this.projectFolder(ticket.projectId);
    const path = ticket.ownClone
      ? await this.clones.ensure({
          mainPath: source.path,
          hostId: source.hostId,
          ticketId: ticket.id,
        })
      : source.path;
    return { type: "host", hostId: source.hostId, workspace: { type: WORKSPACE_UNMANAGED, path } };
  }

  /**
   * Makes the clone of a ticket ready again for a worker that wakes; the
   * close may have removed it. Null for a ticket with no clone of its
   * own: its worker runs in the project's folder, which the plugin never
   * removes.
   */
  async prepare(ticket: Placed): Promise<Placement | null> {
    return ticket.ownClone ? await this.place(ticket) : null;
  }

  /**
   * Whether a worker thread runs in the clone that `prepare` gave. Only
   * a ticket with its own clone can have a worker somewhere else: one
   * that an earlier plugin version started in a bb worktree. bb knows
   * the folder of every thread, so this is read, not guessed, whatever
   * state bb left that worktree in.
   */
  async runsIn(clone: Placement | null, environmentId: string | null): Promise<boolean> {
    if (clone === null) {
      return true;
    }
    if (environmentId === null) {
      return false;
    }
    const environment = await this.bb.sdk.environments.get({ environmentId });
    return environment.path === clone.workspace.path;
  }

  /**
   * Removes the clone of a ticket that ended, when nothing in it would be
   * lost; the log line is the report. A clone with unpushed work stays for
   * the user. A failure here never fails the close: the ticket is closed
   * either way, and a clone left behind loses nothing.
   */
  async release(ticket: Placed): Promise<void> {
    if (!ticket.ownClone) {
      return;
    }
    try {
      const { path: mainPath } = await this.projectFolder(ticket.projectId);
      const retired = await this.clones.retire({ mainPath, ticketId: ticket.id });
      if (retired.kind === "removed") {
        this.bb.log.info(withFields("worker clone removed", { ticketId: ticket.id, ...retired }));
      } else if (retired.kind === "kept") {
        this.bb.log.warn(withFields("worker clone kept", { ticketId: ticket.id, ...retired }));
      }
    } catch (cause) {
      this.bb.log.warn(
        withFields("worker clone check failed; the clone stays", {
          ticketId: ticket.id,
          projectId: ticket.projectId,
          cause: String(cause),
        }),
      );
    }
  }

  /** The local folder of a project, on the machine that holds it. */
  private async projectFolder(projectId: string) {
    const project = await this.bb.sdk.projects.get({ projectId });
    const source = defaultSource(project);
    if (source === undefined || source.type !== "local_path") {
      throw new SupervisorError(`Project ${project.name} has no local folder to run a worker in.`);
    }
    return source;
  }
}

export { type Placed, type Placement, TicketWorkspaces };
