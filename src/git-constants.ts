/**
 * Git executable flags, timeouts, safety allowlists, and clone layout
 * constants for worker repository isolation (`src/clone-git.ts` and
 * `src/worker-clones.ts`).
 */

const GIT_TERMINAL_PROMPT_ENV = "GIT_TERMINAL_PROMPT";

/**
 * Worker clones. A ticket on a git project works in its own clone at
 * `<folder of the main clone>/.clones/<repo>/<ticket id>/`. It sits beside
 * the main clone so the user's path-scoped git identity and signing key
 * apply there too.
 */
export const CLONES_DIRNAME = ".clones";
/** History depth of a new clone: one commit, so a ticket starts fast on a large repository. */
export const CLONE_DEPTH = 1;
/** The remote that a worker clone copies from the main clone. */
export const CLONE_REMOTE = "origin";
/** Found on `PATH`, as for the user's own shell; no path is guessed. */
export const GIT_BIN = "git";
/** A clone talks to the network; a slow remote must not hold a worker slot forever. */
export const GIT_CLONE_TIMEOUT_MS = 300_000;
/** Every other git call reads or writes local files only. */
export const GIT_LOCAL_TIMEOUT_MS = 30_000;
export const GIT_MAX_BUFFER_BYTES = 1_048_576;
/** The most of git's own words that a message or a log line carries. */
export const GIT_ERROR_DETAIL_MAX_CHARS = 2000;
/** The local config key that turns on a repository's own hooks. */
export const GIT_HOOKS_PATH_KEY = "core.hooksPath";
/** The file mode that git gives a submodule in the index. */
export const GIT_SUBMODULE_MODE = "160000";
/** Where a clone keeps the repositories of its submodules, inside `.git`. */
export const GIT_SUBMODULES_DIR = ".git/modules";
/** git's exit code for a config key that is not set. */
export const GIT_CONFIG_UNSET_EXIT = 1;
/**
 * Put before every git command that the plugin runs inside a ticket's
 * clone. The worker can write that clone's config, and git runs programs
 * that a config names (a file-system monitor, a hook). The plugin runs
 * outside the worker's permission mode, so it must run none of them.
 */
export const GIT_IN_CLONE_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "--no-optional-locks",
] as const;
/**
 * The local settings that a clone may hold when the plugin reads its
 * working tree: those of a new clone, and those of a normal commit, fetch
 * and push. Any other setting may name a program that git runs (a filter,
 * a diff or merge driver), so the plugin then keeps the clone unread.
 * An allowlist, because git keeps adding settings that run a program.
 */
export const GIT_INERT_CONFIG_KEYS = [
  /^core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|hookspath)$/u,
  /^remote\..+\.(?:url|pushurl|fetch)$/u,
  /^branch\..+\.(?:remote|merge|rebase|pushremote)$/u,
  /^user\.(?:name|email|signingkey)$/u,
  /^(?:commit|tag)\.gpgsign$/u,
  /^gpg\.format$/u,
  /^push\.(?:default|autosetupremote)$/u,
  /^pull\.(?:rebase|ff)$/u,
] as const;
/** Sign-in data inside a URL (`https://user:token@host`); it must not reach a message or a log. */
export const URL_CREDENTIALS_PATTERN = /(?<=:\/\/)[^/@\s]+@/gu;
/** Stops git from waiting for a password on a terminal that the plugin does not have. */
export const GIT_NO_PROMPT_ENV: Readonly<Record<string, string>> = {
  [GIT_TERMINAL_PROMPT_ENV]: "0",
};
/**
 * The variables that point git at a repository (`git rev-parse
 * --local-env-vars`). The plugin's git calls never inherit them: a
 * leaked `GIT_DIR` makes git change another repository than the folder it
 * runs in. Variables for sign-in (`GIT_SSH_COMMAND`, `GIT_ASKPASS`) stay.
 */
export const GIT_REPOSITORY_ENV_KEYS = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_CONFIG",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_DIR",
  "GIT_GRAFT_FILE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
  "GIT_REPLACE_REF_BASE",
  "GIT_SHALLOW_FILE",
  "GIT_WORK_TREE",
] as const;
