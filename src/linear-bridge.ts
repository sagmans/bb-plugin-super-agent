/**
 * Delegates Linear issue creation and BB thread work bindings to BB's own
 * `bb linear` CLI so Super Agent never holds Linear credentials or duplicates
 * BB's local work-revision state. All CLI calls run via `execFile` with strict
 * argument validation and explicit timeouts, and fail open to internal `T-n`
 * ids so Linear outages never block dispatching or closing work.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import type { PluginLogger } from "@get-bb/plugin-sdk";
import {
  BB_ENTITY_ID_PATTERN,
  BB_PROJECT_ID_ENV_KEY,
  ISSUE_ID_PATTERN,
  LINEAR_ASSIGNEE_SELF,
  LINEAR_CLI_BIN_DEFAULT,
  LINEAR_CLI_ENV_KEY,
  LINEAR_CLI_MAX_BUFFER_BYTES,
  LINEAR_CLI_TIMEOUT_MS,
  LINEAR_CREATED_ID_PATTERN,
  LINEAR_ISSUE_DESCRIPTION_MARKER,
  LINEAR_ISSUE_STATE_PATTERN,
  LINEAR_NO_LEADING_DASH_PATTERN,
  LINEAR_PRIORITY_MAX,
  LINEAR_PRIORITY_MIN,
  LINEAR_SINGLE_LINE_PATTERN,
  LINEAR_TEAM_KEY_PATTERN,
  MACOS_BB_CLI_FALLBACK,
} from "./constants.ts";
import { withFields } from "./log.ts";

/** Parameters needed to create one Linear issue ahead of launching a worker. */
interface CreateLinearIssueInput {
  title: string;
  description?: string | null;
  linearProject?: string | null;
  priority?: number | null;
  teamKey?: string | null;
  bbProjectId: string;
}

/**
 * Where one Linear issue stands. `type` is Linear's fixed state category
 * (`started`, `completed`, ...); `name` is the team's own column name,
 * untrusted text kept only for the user to read.
 */
interface LinearIssueState {
  name: string;
  type: string;
}

/** Narrow interface injected into the supervisor so smoke scenarios stay offline and deterministic. */
interface LinearBridge {
  createIssue: (input: CreateLinearIssueInput) => Promise<string | null>;
  bindThread: (threadId: string, issues: readonly string[]) => Promise<void>;
  addThreadIssues: (threadId: string, issues: readonly string[]) => Promise<void>;
  unlinkThread: (threadId: string, issues: readonly string[]) => Promise<void>;
  /** The issue's workflow state; null when it cannot be read, so callers decide how to fail. */
  issueState: (issue: string) => Promise<LinearIssueState | null>;
}

/**
 * Resolves the local `bb` executable so Finder-launched macOS app processes
 * (whose PATH may omit the app bundle) still reach `bb linear`.
 */
function resolveBbCli(): string {
  // biome-ignore lint/style/noProcessEnv: BB_CLI is the documented host environment override pointing at the active bb binary.
  const configured = process.env[LINEAR_CLI_ENV_KEY]?.trim();
  if (configured !== undefined && configured.length > 0) {
    return configured;
  }
  const sibling = path.join(path.dirname(process.execPath), LINEAR_CLI_BIN_DEFAULT);
  if (existsSync(sibling)) {
    return sibling;
  }
  if (process.platform === "darwin" && existsSync(MACOS_BB_CLI_FALLBACK)) {
    return MACOS_BB_CLI_FALLBACK;
  }
  return LINEAR_CLI_BIN_DEFAULT;
}

/** Executes `bb linear <args>` without a shell so untrusted text can never inject commands. */
function execLinearCli(
  cliPath: string,
  args: readonly string[],
  extraEnv: Record<string, string>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      cliPath,
      ["linear", ...args],
      {
        timeout: LINEAR_CLI_TIMEOUT_MS,
        maxBuffer: LINEAR_CLI_MAX_BUFFER_BYTES,
        // biome-ignore lint/style/noProcessEnv: bb linear requires BB_SERVER_URL, PATH, and host auth inherited from the bb process environment.
        env: { ...process.env, ...extraEnv },
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          const detail = stderr.trim() || stdout.trim() || error.message;
          reject(new Error(detail, { cause: error }));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function isSafeSingleLineArg(value: string): boolean {
  return LINEAR_SINGLE_LINE_PATTERN.test(value) && LINEAR_NO_LEADING_DASH_PATTERN.test(value);
}

/** Builds validated arguments for `bb linear create`, or null when inputs violate CLI safety bounds. */
function buildCreateArgs(input: CreateLinearIssueInput): string[] | null {
  const title = input.title.trim();
  if (title.length === 0 || !isSafeSingleLineArg(title)) {
    return null;
  }
  if (!BB_ENTITY_ID_PATTERN.test(input.bbProjectId)) {
    return null;
  }
  const args = ["create", title, `--assignee=${LINEAR_ASSIGNEE_SELF}`];
  const description = input.description?.trim();
  if (description !== undefined && description.length > 0) {
    args.push(`--description=${description}`);
  }
  const teamKey = input.teamKey?.trim();
  if (teamKey !== undefined && LINEAR_TEAM_KEY_PATTERN.test(teamKey)) {
    args.push(`--team=${teamKey}`);
  }
  if (
    typeof input.priority === "number" &&
    Number.isInteger(input.priority) &&
    input.priority >= LINEAR_PRIORITY_MIN &&
    input.priority <= LINEAR_PRIORITY_MAX
  ) {
    args.push(`--priority=${input.priority}`);
  }
  return args;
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

function validIssues(issues: readonly string[]): string[] {
  return issues.filter((issue) => ISSUE_ID_PATTERN.test(issue));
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
  type CreateLinearIssueInput,
  createNoopLinearBridge,
  type LinearBridge,
  type LinearIssueState,
  parseCreatedIssueId,
  parseIssueState,
};
