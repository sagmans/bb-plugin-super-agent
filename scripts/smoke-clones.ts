/**
 * The clone of a ticket on a git project, with real git and no fake: a
 * remote, the user's main clone and the plugin's clones all live in one
 * temporary folder, and the remote is a `file://` URL, so nothing leaves
 * the machine. The steps prove what the fake hosts cannot: the clone is
 * shallow and still takes a commit, a rebase onto the remote and a push
 * through the repository's hooks; the main clone gets no worktree and
 * stays a normal checkout, also when `GIT_DIR` leaks into the plugin; and
 * a close removes only a clone with nothing unpushed.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { CLONE_DEPTH, CLONES_DIRNAME, GIT_BIN, TICKET_ID_PREFIX } from "../src/constants.ts";
import { WorkerCloneError } from "../src/worker-clone-error.ts";
import { gitEnv, gitWorkerClones, type WorkerClones } from "../src/worker-clones.ts";
import { runSteps, type Step } from "./smoke-support.ts";

const HOST_ID = "host_clones";
const REPO_NAME = "repo";
const BRANCH = "main";
const HOOKS_DIR = ".githooks";
/** The hook writes here, inside the clone's own `.git`, so a push that skipped it is seen. */
const HOOK_LOG = "hook.log";
const PRE_PUSH_HOOK = `#!/bin/sh\necho pre-push >> "$(git rev-parse --git-dir)/${HOOK_LOG}"\n`;
const EXECUTABLE = 0o755;
/** Commits on the remote before any ticket: more than one, so a shallow clone is told from a full one. */
const HISTORY_COMMITS = 3;
/** A shallow clone after one commit fetched from the remote and one of its own. */
const COMMITS_AFTER_REBASE = CLONE_DEPTH + 2;
const DEEPEN_BY = 1;
const TICKET_A = `${TICKET_ID_PREFIX}1`;
const TICKET_B = `${TICKET_ID_PREFIX}2`;
const TICKET_LEAK = `${TICKET_ID_PREFIX}3`;
const TICKET_FOREIGN = `${TICKET_ID_PREFIX}4`;
const UNSAFE_TICKET_ID = "../escape";
/**
 * The steps make commits, so they must not depend on the name, the
 * signing key or the hooks of whoever runs them; the plugin's own git
 * calls still read the user's configuration, as in real use.
 */
const ISOLATED_GIT = [
  "-c",
  "user.name=Smoke",
  "-c",
  "user.email=smoke@example.invalid",
  "-c",
  "commit.gpgsign=false",
  "-c",
  `init.defaultBranch=${BRANCH}`,
] as const;

interface Sandbox {
  /** The temporary folder that holds everything. */
  top: string;
  /** The remote, as the main clone names it. */
  origin: string;
  /** A second checkout that plays other people pushing to the remote. */
  seed: string;
  /** The user's main clone. */
  main: string;
  clones: WorkerClones;
}

const sandboxes = new Set<string>();

/** Git as a user at a terminal runs it, apart from the plugin's own calls. */
function run(cwd: string, ...args: string[]): string {
  return execFileSync(GIT_BIN, [...ISOLATED_GIT, ...args], {
    cwd,
    env: gitEnv(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function commitFile(cwd: string, name: string): void {
  writeFileSync(join(cwd, name), `${name}\n`);
  run(cwd, "add", "--", name);
  run(cwd, "commit", "--quiet", "-m", `add ${name}`);
}

/** A host that sees exactly the files of this machine, or none of them. */
function hostThatSees(everything: boolean) {
  return {
    hosts: {
      pathsExist: ({ paths }: { paths: string[] }) =>
        Promise.resolve({
          existence: Object.fromEntries(
            paths.map((path) => [path, everything && existsSync(path)]),
          ),
        }),
    },
  };
}

/** A remote with some history and a pre-push hook, and the user's main clone of it with hooks on. */
function makeSandbox(): Sandbox {
  const top = mkdtempSync(join(tmpdir(), "super-agent-clones-"));
  sandboxes.add(top);
  const bare = join(top, "origin.git");
  run(top, "init", "--quiet", "--bare", bare);
  const origin = pathToFileURL(bare).href;
  const seed = join(top, "seed");
  run(top, "clone", "--quiet", origin, seed);
  mkdirSync(join(seed, HOOKS_DIR));
  writeFileSync(join(seed, HOOKS_DIR, "pre-push"), PRE_PUSH_HOOK);
  chmodSync(join(seed, HOOKS_DIR, "pre-push"), EXECUTABLE);
  run(seed, "add", "--", HOOKS_DIR);
  run(seed, "commit", "--quiet", "-m", "add hooks");
  for (let index = 1; index < HISTORY_COMMITS; index += 1) {
    commitFile(seed, `history-${index}.txt`);
  }
  run(seed, "push", "--quiet", "origin", BRANCH);
  const home = join(top, "home");
  mkdirSync(home);
  const main = join(home, REPO_NAME);
  run(home, "clone", "--quiet", origin, main);
  run(main, "config", "--local", "core.hooksPath", HOOKS_DIR);
  return { top, origin, seed, main, clones: gitWorkerClones(hostThatSees(true)) };
}

function ensure(sandbox: Sandbox, ticketId: string): Promise<string> {
  return sandbox.clones.ensure({ mainPath: sandbox.main, hostId: HOST_ID, ticketId });
}

function retire(sandbox: Sandbox, ticketId: string) {
  return sandbox.clones.retire({ mainPath: sandbox.main, ticketId });
}

const commitCount = (cwd: string) => Number(run(cwd, "rev-list", "--count", "HEAD"));

/** The user's main clone is as it was: one working tree, and not turned into a bare repository. */
function assertMainUntouched(sandbox: Sandbox): void {
  assert.equal(run(sandbox.main, "worktree", "list").split("\n").length, 1, "a worktree was added");
  assert.equal(run(sandbox.main, "config", "--get", "core.bare"), "false");
  assert.equal(run(sandbox.main, "rev-parse", "--is-inside-work-tree"), "true");
}

async function cloneIsShallowWithOriginAndHooks(): Promise<void> {
  const sandbox = makeSandbox();
  const path = await ensure(sandbox, TICKET_A);
  assert.equal(path, join(sandbox.top, "home", CLONES_DIRNAME, REPO_NAME, TICKET_A));
  assert.equal(run(path, "rev-parse", "--is-shallow-repository"), "true");
  assert.equal(commitCount(path), CLONE_DEPTH);
  assert.equal(run(path, "symbolic-ref", "--short", "HEAD"), BRANCH);
  assert.equal(run(path, "remote", "get-url", "origin"), sandbox.origin);
  assert.equal(run(path, "config", "--local", "--get", "core.hooksPath"), HOOKS_DIR);
  assert.equal(
    run(path, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    run(path, "rev-parse", "--path-format=absolute", "--git-dir"),
    "the clone shares a git folder with another checkout",
  );
  assertMainUntouched(sandbox);
}

async function parallelTicketsShareNoWorkingTree(): Promise<void> {
  const sandbox = makeSandbox();
  const [first, second] = await Promise.all([ensure(sandbox, TICKET_A), ensure(sandbox, TICKET_B)]);
  assert.notEqual(first, second);
  writeFileSync(join(first, "only-here.txt"), "work in progress\n");
  assert.equal(existsSync(join(second, "only-here.txt")), false);
  assert.equal(await ensure(sandbox, TICKET_A), first, "the ticket did not get its clone back");
  assert.ok(existsSync(join(first, "only-here.txt")), "the ticket's work was lost with its clone");
}

/**
 * What a worker does to deliver: commit, take what others pushed
 * meanwhile, rebase onto it, and push through the repository's hook. The
 * history grows only by the commits that were fetched, and the clone
 * stays shallow; older history comes only on request.
 */
async function shallowCloneCommitsRebasesAndPushes(): Promise<void> {
  const sandbox = makeSandbox();
  const path = await ensure(sandbox, TICKET_A);
  commitFile(path, "ticket-work.txt");
  commitFile(sandbox.seed, "pushed-meanwhile.txt");
  run(sandbox.seed, "push", "--quiet", "origin", BRANCH);
  run(path, "fetch", "--quiet", "origin");
  run(path, "rebase", "--quiet", `origin/${BRANCH}`);
  run(path, "push", "--quiet", "origin", `HEAD:${BRANCH}`);
  assert.equal(
    readFileSync(join(path, ".git", HOOK_LOG), "utf8").trim(),
    "pre-push",
    "the push did not run the repository's hook",
  );
  assert.equal(
    run(sandbox.seed, "ls-remote", "origin", `refs/heads/${BRANCH}`).split("\t")[0],
    run(path, "rev-parse", "HEAD"),
    "the remote does not have the ticket's commit",
  );
  assert.equal(commitCount(path), COMMITS_AFTER_REBASE, "the rebase got more history than needed");
  assert.equal(run(path, "rev-parse", "--is-shallow-repository"), "true");
  run(path, "fetch", "--quiet", `--deepen=${DEEPEN_BY}`, "origin");
  assert.equal(commitCount(path), COMMITS_AFTER_REBASE + DEEPEN_BY);
}

async function closeRemovesOnlyPushedClone(): Promise<void> {
  const sandbox = makeSandbox();
  const path = await ensure(sandbox, TICKET_A);
  writeFileSync(join(path, "notes.txt"), "not committed\n");
  assert.deepEqual(await retire(sandbox, TICKET_A), {
    kind: "kept",
    path,
    reasons: ["uncommitted or untracked files"],
  });
  run(path, "add", "--", "notes.txt");
  run(path, "commit", "--quiet", "-m", "add notes");
  assert.deepEqual(await retire(sandbox, TICKET_A), {
    kind: "kept",
    path,
    reasons: ["commits that are on no remote branch"],
  });
  assert.ok(existsSync(join(path, "notes.txt")), "a clone with unpushed work was removed");
  run(path, "push", "--quiet", "origin", `HEAD:${BRANCH}`);
  const tip = run(path, "rev-parse", "--short", "HEAD");
  assert.deepEqual(await retire(sandbox, TICKET_A), {
    kind: "removed",
    path,
    tips: [`${BRANCH}@${tip}`],
  });
  assert.equal(existsSync(path), false);
  assert.deepEqual(await retire(sandbox, TICKET_A), { kind: "absent" });
  assertMainUntouched(sandbox);
}

/**
 * The fault that made the user's checkouts bare: a `GIT_DIR` that leaked
 * into a process which then ran git. The plugin's git must act on the
 * folder it names, whatever the bb process inherited.
 */
async function leakedGitDirDoesNotReachTheMainClone(): Promise<void> {
  const sandbox = makeSandbox();
  // biome-ignore-start lint/style/noProcessEnv: the step stages the leaked variables in this process, where the plugin reads them.
  process.env.GIT_DIR = join(sandbox.main, ".git");
  process.env.GIT_WORK_TREE = sandbox.main;
  try {
    const path = await ensure(sandbox, TICKET_LEAK);
    assert.equal(run(path, "rev-parse", "--show-toplevel").endsWith(TICKET_LEAK), true);
    assert.deepEqual(await retire(sandbox, TICKET_LEAK), {
      kind: "removed",
      path,
      tips: [`${BRANCH}@${run(sandbox.main, "rev-parse", "--short", "HEAD")}`],
    });
  } finally {
    delete process.env.GIT_DIR;
    delete process.env.GIT_WORK_TREE;
  }
  // biome-ignore-end lint/style/noProcessEnv: see above.
  assertMainUntouched(sandbox);
  assert.equal(run(sandbox.main, "status", "--porcelain"), "");
}

async function foreignFolderIsRefusedAndKept(): Promise<void> {
  const sandbox = makeSandbox();
  const foreign = join(sandbox.top, "home", CLONES_DIRNAME, REPO_NAME, TICKET_FOREIGN);
  mkdirSync(foreign, { recursive: true });
  writeFileSync(join(foreign, "keep.txt"), "someone's file\n");
  await assert.rejects(ensure(sandbox, TICKET_FOREIGN), WorkerCloneError);
  assert.equal((await retire(sandbox, TICKET_FOREIGN)).kind, "kept");
  assert.ok(existsSync(join(foreign, "keep.txt")), "a folder that is no clone was removed");
  await assert.rejects(ensure(sandbox, UNSAFE_TICKET_ID), WorkerCloneError);
  await assert.rejects(retire(sandbox, UNSAFE_TICKET_ID), WorkerCloneError);
}

async function cloneThatTheHostCannotSeeFailsTheStart(): Promise<void> {
  const sandbox = makeSandbox();
  const elsewhere = gitWorkerClones(hostThatSees(false));
  await assert.rejects(
    elsewhere.ensure({ mainPath: sandbox.main, hostId: HOST_ID, ticketId: TICKET_A }),
    WorkerCloneError,
  );
  await assert.rejects(
    sandbox.clones.ensure({ mainPath: sandbox.top, hostId: HOST_ID, ticketId: TICKET_A }),
    WorkerCloneError,
    "a folder that is no clone with a remote got a ticket clone",
  );
}

const CLONES: Step[] = [
  ["a ticket's clone is shallow, with the origin and the hooks", cloneIsShallowWithOriginAndHooks],
  ["parallel tickets do not share a working tree", parallelTicketsShareNoWorkingTree],
  ["a shallow clone commits, rebases and pushes", shallowCloneCommitsRebasesAndPushes],
  ["a close removes only a clone with nothing unpushed", closeRemovesOnlyPushedClone],
  ["a leaked GIT_DIR does not reach the main clone", leakedGitDirDoesNotReachTheMainClone],
  ["a folder that is not the ticket's clone is refused", foreignFolderIsRefusedAndKept],
  ["a clone that the host cannot see fails the start", cloneThatTheHostCannotSeeFailsTheStart],
];

/** Removes the temporary folders of the steps; each came from `mkdtemp`, so none is a real folder. */
async function removeSandboxes(): Promise<void> {
  const tops = [...sandboxes];
  sandboxes.clear();
  await Promise.all(tops.map((top) => rm(top, { recursive: true, force: true })));
}

function runClones(): Promise<void> {
  return runSteps("clones", CLONES, removeSandboxes);
}

export { runClones };
