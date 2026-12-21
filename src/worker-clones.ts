/**
 * The clone a ticket on a git project works in. Each ticket gets its own
 * clone, so parallel tickets never share a working tree, and none shares
 * `.git/config` with the user's main clone. A linked git worktree does
 * share it: a `git init` that a worker ran with a leaked `GIT_DIR` set
 * `core.bare=true` on the user's own checkouts. So the plugin makes the
 * clone itself and never asks bb for a managed worktree.
 *
 * bb has no call that runs a command on a host, so git runs on the bb
 * server machine, as the new-project folder is made there (see
 * `projects.ts`). The same check through bb then confirms that the
 * worker's host sees the clone, which fails closed for a project on
 * another machine.
 */

import { lstat, mkdir, realpath, rm, rmdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { git, gitInClone, gitInCloneFinds, withoutCredentials } from "./clone-git.ts";
import { TICKET_ID_PATTERN } from "./constants.ts";
import {
  CLONE_DEPTH,
  CLONE_REMOTE,
  CLONES_DIRNAME,
  GIT_CLONE_TIMEOUT_MS,
  GIT_CONFIG_UNSET_EXIT,
  GIT_HOOKS_PATH_KEY,
  GIT_INERT_CONFIG_KEYS,
  GIT_SUBMODULE_MODE,
  GIT_SUBMODULES_DIR,
} from "./git-constants.ts";
import { WorkerCloneError } from "./worker-clone-error.ts";

/** Which clone: the project's main clone, the host its worker runs on, and the ticket. */
interface CloneRequest {
  mainPath: string;
  hostId: string;
  ticketId: string;
}

/**
 * What became of a closed ticket's clone. `kept` names every kind of
 * unpushed work, or the one thing that stopped the plugin from reading
 * the clone, so the log line is the report of the check before a delete.
 */
type CloneRetirement =
  | { kind: "absent" }
  | { kind: "removed"; path: string; tips: string[] }
  | { kind: "kept"; path: string; reasons: string[] };

/** Narrow interface given to the supervisor, so the smoke scenarios with a fake bb need no git. */
interface WorkerClones {
  /** Makes the ticket's clone, or finds the one it already has; returns its folder. */
  ensure: (request: CloneRequest) => Promise<string>;
  /** Removes the clone of a ticket that ended, only when nothing in it would be lost. */
  retire: (request: Pick<CloneRequest, "mainPath" | "ticketId">) => Promise<CloneRetirement>;
}

/** Whether something is at the path; a symlink counts, and is refused later. */
async function isPresent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw cause;
  }
}

/**
 * Where a ticket's clone goes. The ticket id is the folder name: it is
 * unique, it never changes, and its pattern holds no path separator, so
 * the folder is always directly inside the repository's clone folder.
 */
function cloneLocation(mainPath: string, ticketId: string): { root: string; path: string } {
  const main = resolve(mainPath);
  const repo = basename(main);
  if (!(isAbsolute(mainPath) && TICKET_ID_PATTERN.test(ticketId)) || repo === "") {
    throw new WorkerCloneError(
      `Cannot place a clone for ticket ${JSON.stringify(ticketId)} beside ${JSON.stringify(mainPath)}.`,
    );
  }
  const root = join(dirname(main), CLONES_DIRNAME, repo);
  return { root, path: join(root, ticketId) };
}

/**
 * Whether a hooks path of the main clone is safe to copy: a folder inside
 * the repository. An absolute path would point the clone at the main
 * clone's files, and `..` at files outside both.
 */
function isRepoRelative(hooksPath: string): boolean {
  const clean = normalize(hooksPath);
  return (
    hooksPath !== "" &&
    !hooksPath.startsWith("-") &&
    !isAbsolute(clean) &&
    clean !== ".." &&
    !clean.startsWith(`..${sep}`)
  );
}

/** git's own words for a failure, which the user needs to repair it (an expired sign-in, no network). */
const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/** The main clone's remote; the ticket's clone must come from the same place. */
async function originOf(mainPath: string): Promise<string> {
  try {
    return await git(mainPath, ["remote", "get-url", CLONE_REMOTE]);
  } catch (cause) {
    throw new WorkerCloneError(
      `Cannot read the ${CLONE_REMOTE} remote of ${mainPath} on the bb server machine. A ticket on a git project needs the project's folder there. ${messageOf(cause)}`,
      { cause },
    );
  }
}

/**
 * A shallow clone from the remote, never from the main clone's folder:
 * git ignores `--depth` for a local path, and the remote also gives the
 * newest default branch, not the state of the user's checkout.
 *
 * `--depth` alone follows only the default branch. A branch that the
 * worker pushes would then get no remote-tracking ref, and the check
 * before a removal would read its commits as unpushed for ever. So every
 * branch is followed, each with one commit.
 */
async function create(root: string, path: string, origin: string) {
  try {
    await mkdir(root, { recursive: true });
    await git(
      root,
      [
        "clone",
        `--depth=${CLONE_DEPTH}`,
        "--no-single-branch",
        "--origin",
        CLONE_REMOTE,
        "--",
        origin,
        path,
      ],
      { timeoutMs: GIT_CLONE_TIMEOUT_MS },
    );
  } catch (cause) {
    throw new WorkerCloneError(
      `Cannot clone ${withoutCredentials(origin)} into ${path}. ${messageOf(cause)}`,
      { cause },
    );
  }
}

/**
 * Turns on the repository's hooks in the new clone, as they are in the
 * main clone. Only the config value is copied; no script of the
 * repository runs here, outside the worker's permission mode. It runs
 * for a clone that exists too: a start that failed after the clone was
 * made must not leave a clone whose pushes skip the hooks.
 */
async function copyHooksPath(mainPath: string, path: string): Promise<void> {
  const hooksPath = await git(mainPath, ["config", "--local", "--get", GIT_HOOKS_PATH_KEY], {
    emptyOnExit: GIT_CONFIG_UNSET_EXIT,
  });
  if (!(isRepoRelative(hooksPath) && (await isPresent(join(path, hooksPath))))) {
    return;
  }
  await gitInClone(path, ["config", "--local", GIT_HOOKS_PATH_KEY, hooksPath]);
}

/** A folder already at the ticket's place is used only when it is that clone. */
async function requireOwnClone(path: string, origin: string): Promise<void> {
  const problem =
    (await cloneProblem(path)) ??
    ((await remoteOf(path)) === origin ? null : `not a clone of ${withoutCredentials(origin)}`);
  if (problem !== null) {
    throw new WorkerCloneError(
      `${path} exists and is not this ticket's clone (${problem}). Move it away, then try the ticket again.`,
    );
  }
}

/** The remote of a folder at a ticket's place; empty when it has none. */
function remoteOf(path: string): Promise<string> {
  return gitInClone(path, ["remote", "get-url", CLONE_REMOTE]).catch(() => "");
}

/** Why the folder is not a clone of its own, or null when it is one. */
async function cloneProblem(path: string): Promise<string | null> {
  if (!(await lstat(path)).isDirectory()) {
    return "not a plain folder";
  }
  try {
    const top = await gitInClone(path, ["rev-parse", "--show-toplevel"]);
    return (await realpath(top)) === (await realpath(path)) ? null : "not the top of a clone";
  } catch {
    return "not a git clone";
  }
}

/**
 * The clone's own settings that the plugin does not know to be inert:
 * see `GIT_INERT_CONFIG_KEYS`. Reading the list runs nothing.
 */
async function unknownSettings(path: string): Promise<string[]> {
  const keys = await gitInClone(path, ["config", "--local", "--list", "--name-only"]);
  return keys
    .split("\n")
    .filter((key) => key !== "" && !GIT_INERT_CONFIG_KEYS.some((inert) => inert.test(key)));
}

/**
 * Whether the clone holds a submodule. A submodule is a second repository
 * with settings and commits of its own, so neither the settings check nor
 * the unpushed-work check of the clone covers it. Reading the index and
 * one folder runs nothing.
 */
async function hasSubmodules(path: string): Promise<boolean> {
  if (await isPresent(join(path, GIT_SUBMODULES_DIR))) {
    return true;
  }
  return gitInCloneFinds(path, ["ls-files", "--stage"], (entry) =>
    entry.startsWith(`${GIT_SUBMODULE_MODE} `),
  );
}

/**
 * Everything that a delete would lose. The remote is not asked: a push
 * moves the clone's own remote-tracking refs, so they already say what
 * the remote has. A clone that the plugin cannot read safely is kept.
 */
async function reasonsToKeep(root: string, path: string): Promise<string[]> {
  const problem = await cloneProblem(path);
  if (problem !== null) {
    return [problem];
  }
  // Cannot differ today: the ticket id holds no separator and a symlink is
  // refused above. It stays as the last check before a recursive delete.
  if (dirname(await realpath(path)) !== (await realpath(root))) {
    return ["not inside the clone folder"];
  }
  const unknown = await unknownSettings(path);
  if (unknown.length > 0) {
    return [`git settings that the plugin does not read past: ${unknown.join(", ")}`];
  }
  if (await hasSubmodules(path)) {
    return ["submodules, which the plugin does not read"];
  }
  const [changes, stashes, unpushed] = await Promise.all([
    // No submodule is left here; the option keeps git out of one that appears meanwhile.
    gitInClone(path, ["status", "--porcelain", "--ignore-submodules=all"]),
    // The ref, not `git stash list`: that is `git log`, which can run a signature program.
    gitInClone(path, ["for-each-ref", "refs/stash"]),
    gitInClone(path, [
      "rev-list",
      "--max-count=1",
      "HEAD",
      "--branches",
      "--tags",
      "--not",
      "--remotes",
    ]),
  ]);
  return [
    ...(changes === "" ? [] : ["uncommitted or untracked files"]),
    ...(stashes === "" ? [] : ["stashed changes"]),
    ...(unpushed === "" ? [] : ["commits that are on no remote branch"]),
  ];
}

/** The branch tips of a clone about to be removed, for the report of the delete. */
async function branchTips(path: string): Promise<string[]> {
  const tips = await gitInClone(path, [
    "for-each-ref",
    "--format=%(refname:short)@%(objectname:short)",
    "refs/heads",
  ]);
  return tips === "" ? [] : tips.split("\n");
}

type Hosts = Pick<BbPluginApi["sdk"]["hosts"], "pathsExist">;

async function ensureClone(hosts: Hosts, request: CloneRequest): Promise<string> {
  const { mainPath, hostId, ticketId } = request;
  const { root, path } = cloneLocation(mainPath, ticketId);
  const origin = await originOf(mainPath);
  if (await isPresent(path)) {
    // A retry, a replacement worker or a resume: the ticket keeps the
    // clone it has, with whatever work is in it.
    await requireOwnClone(path, origin);
  } else {
    await create(root, path, origin);
  }
  await copyHooksPath(mainPath, path);
  const seen = await hosts.pathsExist({ hostId, paths: [path] });
  if (seen.existence[path] !== true) {
    throw new WorkerCloneError(
      `Made ${path} on the bb server machine, but host ${hostId} cannot see it. A ticket on a git project needs the project's folder on the bb server machine.`,
    );
  }
  return path;
}

async function retireClone({
  mainPath,
  ticketId,
}: Pick<CloneRequest, "mainPath" | "ticketId">): Promise<CloneRetirement> {
  const { root, path } = cloneLocation(mainPath, ticketId);
  if (!(await isPresent(path))) {
    return { kind: "absent" };
  }
  // The dry run: every reason to keep the clone is read before any delete.
  const reasons = await reasonsToKeep(root, path);
  if (reasons.length > 0) {
    return { kind: "kept", path, reasons };
  }
  const tips = await branchTips(path);
  await rm(path, { recursive: true, force: true });
  // rmdir only removes an empty folder, so the clones of other tickets stay.
  await rmdir(root).catch(() => undefined);
  return { kind: "removed", path, tips };
}

/** The real `WorkerClones`: plain git on the bb server machine. */
function gitWorkerClones(sdk: { hosts: Hosts }): WorkerClones {
  return { ensure: (request) => ensureClone(sdk.hosts, request), retire: retireClone };
}

export { type CloneRequest, type CloneRetirement, gitWorkerClones, type WorkerClones };
