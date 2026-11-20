/**
 * Coordinates Linear issue creation and BB thread work bindings across the
 * ticket lifecycle while leaving all Linear workflow status transitions to
 * the worker threads themselves. It also reads issue states, so an
 * accepted ticket closes only once the worker finished its issues.
 */

import { LINEAR_FINISHED_STATE_TYPES } from "./constants.ts";
import type { CreateLinearIssueInput, LinearBridge, LinearIssueState } from "./linear-bridge.ts";
import { normalizeIssues, type Ticket } from "./ticket-model.ts";
import { isOpen } from "./ticket-transitions.ts";

/** Issue creation details supplied by the router; `bbProjectId` comes from the resolved BB project. */
type CreateIssueDraft = Omit<CreateLinearIssueInput, "bbProjectId">;

/** One linked issue that keeps an accepted ticket open, with the state it was read in. */
interface UnfinishedIssue {
  issue: string;
  state: LinearIssueState;
}

/**
 * The unfinished issues for a worker prompt: validated ids and Linear's
 * fixed state types only, so no text from Linear reaches the worker as
 * the plugin's own words.
 */
function unfinishedForWorker(unfinished: readonly UnfinishedIssue[]): string {
  return unfinished.map(({ issue, state }) => `${issue} (${state.type})`).join(", ");
}

/** The unfinished issues for the user, with the team's own state names. */
function unfinishedForUser(unfinished: readonly UnfinishedIssue[]): string {
  return unfinished.map(({ issue, state }) => `${issue} is ${state.name}`).join(", ");
}

class LinearSync {
  private readonly linearTracking: () => boolean;
  private readonly bridge: LinearBridge;

  constructor(linearTracking: () => boolean, bridge: LinearBridge) {
    this.linearTracking = linearTracking;
    this.bridge = bridge;
  }

  /** Whether Linear-first tracking is enabled right now. */
  enabled(): boolean {
    return this.linearTracking();
  }

  /** Resolves explicit or newly created Linear issues ahead of ticket creation. */
  async prepareDispatchIssues(
    bbProjectId: string,
    explicitIssues: readonly string[] | undefined,
    createIssue: CreateIssueDraft | undefined,
  ): Promise<string[]> {
    if (!this.linearTracking()) {
      return [];
    }
    const linked = normalizeIssues(explicitIssues ?? []);
    if (linked.length > 0 || createIssue === undefined) {
      return linked;
    }
    const created = await this.bridge.createIssue({ ...createIssue, bbProjectId });
    return created === null ? [] : [created];
  }

  /** Binds linked Linear issues to a newly launched worker thread. */
  async bindLaunched(threadId: string, issues: readonly string[]): Promise<void> {
    if (this.linearTracking() && issues.length > 0) {
      await this.bridge.bindThread(threadId, issues);
    }
  }

  /** Incrementally binds newly reported issues onto a running worker thread. */
  async syncReported(
    threadId: string,
    previousIssues: readonly string[],
    recordedIssues: readonly string[],
  ): Promise<void> {
    if (!this.linearTracking()) {
      return;
    }
    const added = recordedIssues.filter((id) => !previousIssues.includes(id));
    if (added.length === 0) {
      return;
    }
    if (previousIssues.length === 0) {
      await this.bridge.bindThread(threadId, added);
    } else {
      await this.bridge.addThreadIssues(threadId, added);
    }
  }

  /** Re-binds an existing worker thread when a closed ticket resumes; new workers bind on launch. */
  async rebindResumed(previous: Ticket, updated: Ticket): Promise<void> {
    if (
      !isOpen(previous) &&
      this.linearTracking() &&
      updated.workerThreadId !== null &&
      updated.workerThreadId === previous.workerThreadId &&
      updated.issues.length > 0
    ) {
      await this.bridge.bindThread(updated.workerThreadId, updated.issues);
    }
  }

  /**
   * The ticket's linked issues that are readably not finished. An issue
   * whose state cannot be read does not count: like every Linear call
   * here, the check fails open, so a Linear outage never keeps the user
   * from closing a ticket. Empty when tracking is off.
   */
  async unfinishedIssues(ticket: Ticket): Promise<UnfinishedIssue[]> {
    if (!this.linearTracking() || ticket.issues.length === 0) {
      return [];
    }
    const states = await Promise.all(ticket.issues.map((issue) => this.bridge.issueState(issue)));
    return ticket.issues.flatMap((issue, index) => {
      const state = states[index];
      return state === null || LINEAR_FINISHED_STATE_TYPES.has(state.type)
        ? []
        : [{ issue, state }];
    });
  }

  /** Finishes BB thread work bindings on close without modifying Linear issue statuses. */
  async unlinkClosed(ticket: Ticket | undefined): Promise<void> {
    if (ticket === undefined || ticket.workerThreadId === null || ticket.issues.length === 0) {
      return;
    }
    await this.bridge.unlinkThread(ticket.workerThreadId, ticket.issues);
  }
}

export {
  type CreateIssueDraft,
  LinearSync,
  type UnfinishedIssue,
  unfinishedForUser,
  unfinishedForWorker,
};
