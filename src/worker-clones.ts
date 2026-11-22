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

import { execFile } from "node:child_process";
import { lstat, mkdir, realpath, rm, rmdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import process from "node:process";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  CLONE_DEPTH,
  CLONE_REMOTE,
  CLONES_DIRNAME,
  GIT_BIN,
  GIT_CLONE_TIMEOUT_MS,
  GIT_HOOKS_PATH_KEY,
  GIT_LOCAL_TIMEOUT_MS,
  GIT_MAX_BUFFER_BYTES,
  GIT_NO_PROMPT_ENV,
  GIT_REPOSITORY_ENV_KEYS,
  TICKET_ID_PATTERN,
} from "./constants.ts";
import { WorkerCloneError } from "./worker-clone-error.ts";

/** Which clone: the project's main clone, the host its worker runs on, and the ticket. */
interface CloneRequest {
  mainPath: string;
  hostId: string;
  ticketId: string;
}

/**
 * What became of a closed ticket's clone. `kept` names every reason, so
 * the log line is the report of the check that ran before any delete.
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

/** Runs git without a shell and returns its trimmed output; the folder is always named. */
function git(cwd: string, args: readonly string[], timeoutMs = GIT_LOCAL_TIMEOUT_MS) {
  return new Promise<string>((done, fail) => {
    execFile(
      GIT_BIN,
      args,
      { cwd, timeout: timeoutMs, maxBuffer: GIT_MAX_BUFFER_BYTES, env: gitEnv() },
      (error, stdout, stderr) => {
        if (error === null) {
          done(stdout.trim());
          return;
        }
        const detail = stderr.trim() || stdout.trim() || error.message;
        fail(new Error(`git ${args[0]} failed in ${cwd}: ${detail}`, { cause: error }));
      },
    );
  });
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

/** The main clone's remote; the ticket's clone must come from the same place. */
async function originOf(mainPath: string): Promise<string> {
  try {
    return await git(mainPath, ["remote", "get-url", CLONE_REMOTE]);
  } catch (cause) {
    throw new WorkerCloneError(
      `Cannot read the ${CLONE_REMOTE} remote of ${mainPath} on the bb server machine. A ticket on a git project needs the project's folder there.`,
      { cause },
    );
  }
}

/**
 * A shallow clone from the remote, never from the main clone's folder:
 * git ignores `--depth` for a local path, and the remote also gives the
 * newest default branch, not the state of the user's checkout.
 */
async function create(mainPath: string, root: string, path: string, origin: string) {
  try {
    await mkdir(root, { recursive: true });
    await git(
      root,
      ["clone", `--depth=${CLONE_DEPTH}`, "--origin", CLONE_REMOTE, "--", origin, path],
      GIT_CLONE_TIMEOUT_MS,
    );
  } catch (cause) {
    throw new WorkerCloneError(`Cannot clone ${origin} into ${path}.`, { cause });
  }
  await copyHooksPath(mainPath, path);
}

/**
 * Turns on the repository's hooks in the new clone, as they are in the
 * main clone. Only the config value is copied; no script of the
 * repository runs here, outside the worker's permission mode.
 */
async function copyHooksPath(mainPath: string, path: string): Promise<void> {
  const hooksPath = await git(mainPath, ["config", "--local", "--get", GIT_HOOKS_PATH_KEY]).catch(
    // Exit 1 is git's answer for a key that is not set.
    () => "",
  );
  if (!(isRepoRelative(hooksPath) && (await isPresent(join(path, hooksPath))))) {
    return;
  }
  await git(path, ["config", "--local", GIT_HOOKS_PATH_KEY, hooksPath]);
}

/** A folder already at the ticket's place is used only when it is that clone. */
async function requireOwnClone(path: string, origin: string): Promise<void> {
  const problem = await cloneProblem(path);
  const found = problem === null ? await git(path, ["remote", "get-url", CLONE_REMOTE]) : "";
  if (problem !== null || found !== origin) {
    throw new WorkerCloneError(
      `${path} exists and is not this ticket's clone of ${origin}${problem === null ? "" : ` (${problem})`}. Move it away, then try the ticket again.`,
    );
  }
}

/** Why the folder is not a clone of its own, or null when it is one. */
async function cloneProblem(path: string): Promise<string | null> {
  if (!(await lstat(path)).isDirectory()) {
    return "not a plain folder";
  }
  try {
    const top = await git(path, ["rev-parse", "--show-toplevel"]);
    return (await realpath(top)) === (await realpath(path)) ? null : "not the top of a clone";
  } catch {
    return "not a git clone";
  }
}

/**
 * Everything that a delete would lose. The remote is not asked: a push
 * moves the clone's own remote-tracking refs, so they already say what
 * the remote has.
 */
async function reasonsToKeep(root: string, path: string): Promise<string[]> {
  const problem = await cloneProblem(path);
  if (problem !== null) {
    return [problem];
  }
  if (dirname(await realpath(path)) !== (await realpath(root))) {
    return ["not inside the clone folder"];
  }
  const [changes, stashes, unpushed] = await Promise.all([
    git(path, ["status", "--porcelain"]),
    git(path, ["stash", "list"]),
    git(path, ["rev-list", "--max-count=1", "HEAD", "--branches", "--not", "--remotes"]),
  ]);
  return [
    ...(changes === "" ? [] : ["uncommitted or untracked files"]),
    ...(stashes === "" ? [] : ["stashed changes"]),
    ...(unpushed === "" ? [] : ["commits that are on no remote branch"]),
  ];
}

/** The branch tips of a clone about to be removed, for the report of the delete. */
async function branchTips(path: string): Promise<string[]> {
  const tips = await git(path, [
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
    await create(mainPath, root, path, origin);
  }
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

export { type CloneRequest, type CloneRetirement, gitEnv, gitWorkerClones, type WorkerClones };
