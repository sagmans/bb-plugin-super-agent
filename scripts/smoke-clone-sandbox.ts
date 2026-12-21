/**
 * The real-git sandbox of the clone steps in `smoke-clones.ts`: a remote,
 * a second checkout that plays other people, and the user's main clone,
 * all in one temporary folder. Kept apart so the steps show only the rule
 * that each one proves.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gitEnv } from "../src/clone-git.ts";
import { GIT_BIN } from "../src/git-constants.ts";
import { gitWorkerClones, type WorkerClones } from "../src/worker-clones.ts";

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

/** Removes the temporary folders of the steps; each came from `mkdtemp`, so none is a real folder. */
async function removeSandboxes(): Promise<void> {
  const tops = [...sandboxes];
  sandboxes.clear();
  await Promise.all(tops.map((top) => rm(top, { recursive: true, force: true })));
}

export {
  assertMainUntouched,
  BRANCH,
  commitCount,
  commitFile,
  ensure,
  HOOK_LOG,
  HOOKS_DIR,
  HOST_ID,
  hostThatSees,
  makeSandbox,
  REPO_NAME,
  removeSandboxes,
  retire,
  run,
};
