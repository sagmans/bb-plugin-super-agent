/**
 * How the plugin runs git for ticket clones. Kept apart from
 * `worker-clones.ts` so the rules of every git call (no shell, a clean
 * environment, a time limit, no sign-in data in a message, no command
 * from a clone's settings) are in one place, away from the clone's life.
 */

import { execFile, spawn } from "node:child_process";
import process from "node:process";
import {
  GIT_BIN,
  GIT_ERROR_DETAIL_MAX_CHARS,
  GIT_IN_CLONE_ARGS,
  GIT_LOCAL_TIMEOUT_MS,
  GIT_MAX_BUFFER_BYTES,
  GIT_NO_PROMPT_ENV,
  GIT_REPOSITORY_ENV_KEYS,
  URL_CREDENTIALS_PATTERN,
} from "./git-constants.ts";
import { WorkerCloneError } from "./worker-clone-error.ts";

/**
 * The environment of every git call of the plugin, and of the smoke
 * scenario that proves it: see `GIT_REPOSITORY_ENV_KEYS`.
 */
function gitEnv(): NodeJS.ProcessEnv {
  // biome-ignore lint/style/noProcessEnv: git needs PATH, HOME and the user's sign-in variables from the bb process.
  const env: NodeJS.ProcessEnv = { ...process.env, ...GIT_NO_PROMPT_ENV };
  for (const key of GIT_REPOSITORY_ENV_KEYS) {
    delete env[key];
  }
  return env;
}

/** A remote URL, or git's own words, without the sign-in data a URL can hold. */
function withoutCredentials(text: string): string {
  return text.replace(URL_CREDENTIALS_PATTERN, "");
}

/** git's own words for a failure, cut to a size that a message and a log line can hold. */
function detailOf(text: string): string {
  return withoutCredentials(text).slice(0, GIT_ERROR_DETAIL_MAX_CHARS);
}

/** How one git call differs from a local read. */
interface GitCall {
  /** A clone talks to the network and gets more time. */
  timeoutMs?: number;
  /** An exit code that means "nothing", such as a config key that is not set. */
  emptyOnExit?: number;
  /** The folder is a ticket's clone, whose config the worker can write: see `GIT_IN_CLONE_ARGS`. */
  inClone?: boolean;
}

/**
 * Runs git without a shell and returns its trimmed output; the folder is
 * always named. Every failure is a `WorkerCloneError`, so whatever the
 * step, a ticket that cannot start says why in git's own words.
 */
function git(cwd: string, args: readonly string[], call: GitCall = {}) {
  const timeout = call.timeoutMs ?? GIT_LOCAL_TIMEOUT_MS;
  const [command] = args;
  return new Promise<string>((done, fail) => {
    execFile(
      GIT_BIN,
      call.inClone ? [...GIT_IN_CLONE_ARGS, ...args] : args,
      { cwd, timeout, maxBuffer: GIT_MAX_BUFFER_BYTES, env: gitEnv() },
      (error, stdout, stderr) => {
        if (error === null) {
          done(stdout.trim());
          return;
        }
        if (call.emptyOnExit !== undefined && error.code === call.emptyOnExit) {
          done("");
          return;
        }
        const detail = detailOf(stderr.trim() || stdout.trim() || error.message);
        fail(new WorkerCloneError(`git ${command} failed in ${cwd}: ${detail}`, { cause: error }));
      },
    );
  });
}

/** git inside a ticket's clone, whose config the worker can write: see `GIT_IN_CLONE_ARGS`. */
function gitInClone(path: string, args: readonly string[], call?: GitCall): Promise<string> {
  return git(path, args, { ...call, inClone: true });
}

/**
 * Whether git inside a ticket's clone prints a line that `wanted`
 * accepts. The output is read as it comes and never kept, so a list with
 * one line for each file of a large repository has no size limit, and
 * git stops at the first line that answers the question.
 */
function gitInCloneFinds(
  path: string,
  args: readonly string[],
  wanted: (line: string) => boolean,
): Promise<boolean> {
  const [command] = args;
  return new Promise<boolean>((done, fail) => {
    const child = spawn(GIT_BIN, [...GIT_IN_CLONE_ARGS, ...args], {
      cwd: path,
      env: gitEnv(),
      timeout: GIT_LOCAL_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let found = false;
    let rest = "";
    let errors = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      if (!found && lines.some(wanted)) {
        found = true;
        child.kill();
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      errors = (errors + chunk).slice(0, GIT_ERROR_DETAIL_MAX_CHARS);
    });
    const failed = (detail: string, cause?: unknown) =>
      fail(new WorkerCloneError(`git ${command} failed in ${path}: ${detail}`, { cause }));
    child.on("error", (cause) => failed(detailOf(cause.message), cause));
    child.on("close", (code, signal) => {
      if (found || (code === 0 && wanted(rest))) {
        done(true);
      } else if (code === 0) {
        done(false);
      } else {
        failed(detailOf(errors.trim() || `exit ${code ?? signal}`));
      }
    });
  });
}

export { git, gitEnv, gitInClone, gitInCloneFinds, withoutCredentials };
