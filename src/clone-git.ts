/**
 * How the plugin runs git for ticket clones. Kept apart from
 * `worker-clones.ts` so the rules of every git call (no shell, a clean
 * environment, a time limit, no sign-in data in a message, no command
 * from a clone's settings) are in one place, away from the clone's life.
 */

import { execFile } from "node:child_process";
import process from "node:process";
import {
  GIT_BIN,
  GIT_IN_CLONE_ARGS,
  GIT_LOCAL_TIMEOUT_MS,
  GIT_MAX_BUFFER_BYTES,
  GIT_NO_PROMPT_ENV,
  GIT_REPOSITORY_ENV_KEYS,
  URL_CREDENTIALS_PATTERN,
} from "./constants.ts";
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
        const detail = withoutCredentials(stderr.trim() || stdout.trim() || error.message);
        fail(new WorkerCloneError(`git ${command} failed in ${cwd}: ${detail}`, { cause: error }));
      },
    );
  });
}

/** git inside a ticket's clone, whose config the worker can write: see `GIT_IN_CLONE_ARGS`. */
function gitInClone(path: string, args: readonly string[], call?: GitCall): Promise<string> {
  return git(path, args, { ...call, inClone: true });
}

export { git, gitEnv, gitInClone, withoutCredentials };
