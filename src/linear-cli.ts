/**
 * Low-level `bb linear` process lookup, subprocess invocation, and validated
 * argument builders used by `CliLinearBridge`.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { BB_ENTITY_ID_PATTERN, ISSUE_ID_PATTERN } from "./constants.ts";
import {
  LINEAR_ASSIGNEE_SELF,
  LINEAR_CLI_BIN_DEFAULT,
  LINEAR_CLI_ENV_KEY,
  LINEAR_CLI_MAX_BUFFER_BYTES,
  LINEAR_CLI_TIMEOUT_MS,
  LINEAR_NO_LEADING_DASH_PATTERN,
  LINEAR_PRIORITY_MAX,
  LINEAR_PRIORITY_MIN,
  LINEAR_SINGLE_LINE_PATTERN,
  LINEAR_TEAM_KEY_PATTERN,
  MACOS_BB_CLI_FALLBACK,
} from "./linear-constants.ts";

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

function validIssues(issues: readonly string[]): string[] {
  return issues.filter((issue) => ISSUE_ID_PATTERN.test(issue));
}

export {
  buildCreateArgs,
  type CreateLinearIssueInput,
  execLinearCli,
  isSafeSingleLineArg,
  resolveBbCli,
  validIssues,
};
