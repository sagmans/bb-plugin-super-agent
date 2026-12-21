/**
 * Recording fake `LinearBridge` and `WorkerClones` doubles used by
 * `scripts/smoke-race-host.ts` and clone path assertions.
 */

import type { LinearBridge } from "../src/linear-bridge.ts";
import type { CreateLinearIssueInput } from "../src/linear-cli.ts";
import type { LinearIssueState } from "../src/ticket-model.ts";
import type { CloneRequest, WorkerClones } from "../src/worker-clones.ts";

/** Where the recording clones put a ticket's clone; no folder is ever made. */
const CLONE_ROOT = "/.clones/race";

/** Recorded Linear bridge calls so smoke steps can verify CLI delegation offline. */
interface LinearCallLog {
  created: CreateLinearIssueInput[];
  bound: Array<{ threadId: string; issues: readonly string[] }>;
  added: Array<{ threadId: string; issues: readonly string[] }>;
  unlinked: Array<{ threadId: string; issues: readonly string[] }>;
  /** Every state read, in order, so a scenario can tell whether Accept looked at Linear. */
  stateReads: string[];
  /**
   * What each issue reads as; a scenario changes it to play the worker
   * moving an issue. An issue not listed cannot be read, as in an outage.
   */
  states: Map<string, LinearIssueState>;
}

/** Recorded clone calls, so a step can tell which ticket got a clone and which clone was checked for removal. */
interface CloneCallLog {
  ensured: CloneRequest[];
  retired: string[];
}

const clonePath = (ticketId: string) => `${CLONE_ROOT}/${ticketId}`;

/** In-memory Linear bridge so smoke runs never invoke the host's real `bb linear` CLI. */
function recordingLinearBridge(createdIssueIds: readonly (string | null)[] = []): {
  bridge: LinearBridge;
  calls: LinearCallLog;
} {
  const queue = [...createdIssueIds];
  const calls: LinearCallLog = {
    created: [],
    bound: [],
    added: [],
    unlinked: [],
    stateReads: [],
    states: new Map(),
  };
  const bridge: LinearBridge = {
    createIssue: (input) => {
      calls.created.push(input);
      return Promise.resolve(queue.length > 0 ? (queue.shift() ?? null) : null);
    },
    bindThread: (threadId, issues) => {
      calls.bound.push({ threadId, issues: [...issues] });
      return Promise.resolve();
    },
    addThreadIssues: (threadId, issues) => {
      calls.added.push({ threadId, issues: [...issues] });
      return Promise.resolve();
    },
    unlinkThread: (threadId, issues) => {
      calls.unlinked.push({ threadId, issues: [...issues] });
      return Promise.resolve();
    },
    issueState: (issue) => {
      calls.stateReads.push(issue);
      return Promise.resolve(calls.states.get(issue) ?? null);
    },
  };
  return { bridge, calls };
}

/** In-memory clones, so the fake hosts need no git, no network and no real folder. */
function recordingClones(failure?: () => Error | undefined): {
  clones: WorkerClones;
  calls: CloneCallLog;
} {
  const calls: CloneCallLog = { ensured: [], retired: [] };
  const clones: WorkerClones = {
    ensure: (request) => {
      calls.ensured.push(request);
      const failed = failure?.();
      if (failed !== undefined) {
        return Promise.reject(failed);
      }
      return Promise.resolve(clonePath(request.ticketId));
    },
    retire: ({ ticketId }) => {
      calls.retired.push(ticketId);
      return Promise.resolve({ kind: "removed", path: clonePath(ticketId), tips: [] });
    },
  };
  return { clones, calls };
}

export { type CloneCallLog, clonePath, type LinearCallLog, recordingClones, recordingLinearBridge };
