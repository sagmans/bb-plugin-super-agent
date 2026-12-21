/**
 * Delegates Linear issue creation and BB thread work bindings to BB's own
 * `bb linear` CLI so Super Agent never holds Linear credentials or duplicates
 * BB's local work-revision state. All CLI calls run via `execFile` with strict
 * argument validation and explicit timeouts, and fail open to internal `T-n`
 * ids so Linear outages never block dispatching or closing work.
 */

import type { PluginLogger } from "@get-bb/plugin-sdk";
import { BB_ENTITY_ID_PATTERN, ISSUE_ID_PATTERN } from "./constants.ts";
import {
  buildCreateArgs,
  type CreateLinearIssueInput,
  execLinearCli,
  isSafeSingleLineArg,
  resolveBbCli,
  validIssues,
} from "./linear-cli.ts";
import {
  BB_PROJECT_ID_ENV_KEY,
  LINEAR_CREATED_ID_PATTERN,
  LINEAR_ISSUE_DESCRIPTION_MARKER,
  LINEAR_ISSUE_STATE_PATTERN,
} from "./linear-constants.ts";
import { withFields } from "./log.ts";
import type { LinearIssueState } from "./ticket-model.ts";

/** Narrow interface injected into the supervisor so smoke scenarios stay offline and deterministic. */
interface LinearBridge {
  createIssue: (input: CreateLinearIssueInput) => Promise<string | null>;
  bindThread: (threadId: string, issues: readonly string[]) => Promise<void>;
  addThreadIssues: (threadId: string, issues: readonly string[]) => Promise<void>;
  unlinkThread: (threadId: string, issues: readonly string[]) => Promise<void>;
  /** The issue's workflow state; null when it cannot be read, so callers decide how to fail. */
  issueState: (issue: string) => Promise<LinearIssueState | null>;
}

/** Extracts a validated Linear identifier from `bb linear create` stdout. */
function parseCreatedIssueId(stdout: string): string | null {
  const match = LINEAR_CREATED_ID_PATTERN.exec(stdout);
  const candidate = match?.groups?.id;
  return candidate !== undefined && ISSUE_ID_PATTERN.test(candidate) ? candidate : null;
}

/**
 * Reads the workflow state from `bb linear issue` output; null when the
 * line is missing. Only the facts above the description are read: the
 * description is free text anyone can write, and a `State:` line in it
 * must not pass for the issue's real state.
 */
function parseIssueState(stdout: string): LinearIssueState | null {
  const end = stdout.indexOf(LINEAR_ISSUE_DESCRIPTION_MARKER);
  const facts = end === -1 ? stdout : stdout.slice(0, end);
  const groups = LINEAR_ISSUE_STATE_PATTERN.exec(facts)?.groups;
  if (groups?.name === undefined || groups.type === undefined) {
    return null;
  }
  return { name: groups.name.trim(), type: groups.type };
}

class CliLinearBridge implements LinearBridge {
  private readonly log: PluginLogger;
  private readonly cliPath: string;

  constructor(log: PluginLogger, cliPath: string = resolveBbCli()) {
    this.log = log;
    this.cliPath = cliPath;
  }

  async createIssue(input: CreateLinearIssueInput): Promise<string | null> {
    const args = buildCreateArgs(input);
    if (args === null) {
      this.log.warn(
        withFields("linear create skipped: invalid input", { bbProjectId: input.bbProjectId }),
      );
      return null;
    }
    const env = { [BB_PROJECT_ID_ENV_KEY]: input.bbProjectId };
    let issueId: string | null;
    try {
      const stdout = await execLinearCli(this.cliPath, args, env);
      issueId = parseCreatedIssueId(stdout);
      if (issueId === null) {
        this.log.warn(
          withFields("linear create returned no issue identifier", {
            bbProjectId: input.bbProjectId,
          }),
        );
        return null;
      }
    } catch (cause) {
      this.log.warn(
        withFields("linear create failed; falling back to internal ticket id", {
          bbProjectId: input.bbProjectId,
          cause: String(cause),
        }),
      );
      return null;
    }
    await this.assignLinearProject(issueId, input.linearProject ?? null, input.bbProjectId, env);
    return issueId;
  }

  async bindThread(threadId: string, issues: readonly string[]): Promise<void> {
    if (!BB_ENTITY_ID_PATTERN.test(threadId)) {
      return;
    }
    const valid = validIssues(issues);
    if (valid.length === 0) {
      return;
    }
    const [first, ...rest] = valid;
    await this.runWorkStep("start", first, threadId);
    await this.addThreadIssues(threadId, rest);
  }

  async addThreadIssues(threadId: string, issues: readonly string[]): Promise<void> {
    if (!BB_ENTITY_ID_PATTERN.test(threadId)) {
      return;
    }
    for (const issue of validIssues(issues)) {
      // biome-ignore lint/performance/noAwaitInLoops: bb linear work tracks a per-thread revision, so concurrent updates would conflict.
      await this.runWorkStep("add", issue, threadId);
    }
  }

  async unlinkThread(threadId: string, issues: readonly string[]): Promise<void> {
    if (!BB_ENTITY_ID_PATTERN.test(threadId)) {
      return;
    }
    for (const issue of validIssues(issues)) {
      // biome-ignore lint/performance/noAwaitInLoops: bb linear work tracks a per-thread revision, so sequential finish avoids revision conflicts.
      await this.runWorkStep("finish", issue, threadId);
    }
  }

  async issueState(issue: string): Promise<LinearIssueState | null> {
    if (!ISSUE_ID_PATTERN.test(issue)) {
      return null;
    }
    try {
      const state = parseIssueState(await execLinearCli(this.cliPath, ["issue", issue], {}));
      if (state === null) {
        this.log.warn(withFields("linear issue state missing from output", { issue }));
      }
      return state;
    } catch (cause) {
      this.log.warn(withFields("linear issue state read failed", { issue, cause: String(cause) }));
      return null;
    }
  }

  /** Assigns a Linear project after creation; leaves the issue in No Project when omitted or null. */
  private async assignLinearProject(
    issueId: string,
    linearProject: string | null,
    bbProjectId: string,
    env: Record<string, string>,
  ): Promise<void> {
    const project = linearProject?.trim();
    if (project === undefined || project.length === 0) {
      return;
    }
    if (!isSafeSingleLineArg(project)) {
      this.log.warn(withFields("linear project assignment skipped: unsafe name", { issueId }));
      return;
    }
    try {
      await execLinearCli(
        this.cliPath,
        ["set", issueId, `--project=${project}`, `--bb-project=${bbProjectId}`],
        env,
      );
    } catch (cause) {
      this.log.warn(
        withFields("linear project assignment failed; issue kept in No Project", {
          issueId,
          linearProject: project,
          cause: String(cause),
        }),
      );
    }
  }

  private async runWorkStep(
    action: "start" | "add" | "finish",
    issue: string,
    threadId: string,
  ): Promise<void> {
    try {
      await execLinearCli(this.cliPath, ["work", action, issue, `--thread=${threadId}`], {});
    } catch (cause) {
      this.log.warn(
        withFields("linear thread work update failed", {
          action,
          issue,
          threadId,
          cause: String(cause),
        }),
      );
    }
  }
}

/** Silent no-op bridge for offline smoke runs that do not assert Linear CLI calls. */
function createNoopLinearBridge(): LinearBridge {
  return {
    createIssue: () => Promise.resolve(null),
    bindThread: () => Promise.resolve(),
    addThreadIssues: () => Promise.resolve(),
    unlinkThread: () => Promise.resolve(),
    issueState: () => Promise.resolve(null),
  };
}

export {
  CliLinearBridge,
  createNoopLinearBridge,
  type LinearBridge,
  parseCreatedIssueId,
  parseIssueState,
};
