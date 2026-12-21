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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { TICKET_ID_PREFIX } from "../src/constants.ts";
import { CLONE_DEPTH, CLONES_DIRNAME } from "../src/git-constants.ts";
import { WorkerCloneError } from "../src/worker-clone-error.ts";
import { gitWorkerClones } from "../src/worker-clones.ts";
import {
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
} from "./smoke-clone-sandbox.ts";
import { runSteps, type Step } from "./smoke-support.ts";

/** A shallow clone after one commit fetched from the remote and one of its own. */
const COMMITS_AFTER_REBASE = CLONE_DEPTH + 2;
const DEEPEN_BY = 1;
const ERROR_PREVIEW_CHARS = 300;
const TICKET_A = `${TICKET_ID_PREFIX}1`;
const TICKET_B = `${TICKET_ID_PREFIX}2`;
const TICKET_LEAK = `${TICKET_ID_PREFIX}3`;
const TICKET_FOREIGN = `${TICKET_ID_PREFIX}4`;
const FEATURE_BRANCH = "feature";
/** A git setting that makes git run a command; a worker can write it into its clone. */
const COMMAND_SETTING = "core.fsmonitor";
/** The file that the planted command makes, when git runs it. */
const COMMAND_MARKER = "ran-by-git";
const UNSAFE_TICKET_ID = "../escape";
/** Enough tracked files, with names long enough, that their list passes the size git's output may have in one piece. */
const MANY_FILES = 12_000;
const LONG_NAME = "a-file-with-a-long-name-so-the-list-of-all-files-is-large".repeat(2);
const SUBMODULE = "sub";
/** A filter makes git run a command for each file it reads; here it sits in the submodule's own settings. */
const SUBMODULE_FILTER = "planted";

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
 * A worker that delivers a branch pushes it under its own name. The clone
 * follows every branch of the remote, so that push counts as pushed work
 * and the clone goes.
 */
async function pushedFeatureBranchLetsTheCloneGo(): Promise<void> {
  const sandbox = makeSandbox();
  const path = await ensure(sandbox, TICKET_A);
  run(path, "checkout", "--quiet", "-b", FEATURE_BRANCH);
  commitFile(path, "feature.txt");
  assert.equal((await retire(sandbox, TICKET_A)).kind, "kept");
  run(path, "push", "--quiet", "origin", FEATURE_BRANCH);
  const retired = await retire(sandbox, TICKET_A);
  assert.equal(retired.kind, "removed", JSON.stringify(retired));
  assert.equal(existsSync(path), false);
}

/**
 * The worker owns its clone's git settings, and some settings name a
 * command that git runs. The plugin runs with more access than a worker
 * may have, so its check at the close must not run such a command: the
 * clone stays, unread, for the user.
 */
async function cloneSettingsRunNoCommandAtTheClose(): Promise<void> {
  const sandbox = makeSandbox();
  const path = await ensure(sandbox, TICKET_A);
  const marker = join(sandbox.top, COMMAND_MARKER);
  run(path, "config", "--local", COMMAND_SETTING, `touch ${marker}`);
  const retired = await retire(sandbox, TICKET_A);
  assert.equal(retired.kind, "kept", JSON.stringify(retired));
  assert.ok(JSON.stringify(retired).includes(COMMAND_SETTING), JSON.stringify(retired));
  assert.equal(existsSync(marker), false, "the plugin ran a command from the clone's settings");
  assert.equal(await ensure(sandbox, TICKET_A), path);
  assert.equal(existsSync(marker), false, "the reuse ran a command from the clone's settings");
}

/**
 * A submodule is a repository of its own inside the clone: its settings
 * can name a command, and its commits can be unpushed while the clone's
 * are pushed. The plugin reads neither, so such a clone stays, and the
 * check runs no command of the submodule.
 */
async function cloneWithSubmoduleStaysUnread(): Promise<void> {
  const sandbox = makeSandbox();
  const path = await ensure(sandbox, TICKET_A);
  const marker = join(sandbox.top, COMMAND_MARKER);
  run(
    path,
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "--quiet",
    "add",
    sandbox.origin,
    SUBMODULE,
  );
  run(path, "commit", "--quiet", "-m", "add submodule");
  run(path, "push", "--quiet", "origin", `HEAD:${BRANCH}`);
  // The clone's own settings look plain again, so only the submodule check can keep it.
  run(path, "config", "--local", "--remove-section", `submodule.${SUBMODULE}`);
  const inner = join(path, SUBMODULE);
  commitFile(inner, "only-in-the-submodule.txt");
  // Set after the commit, so only a later git that reads the changed file can run it.
  run(inner, "config", "--local", `filter.${SUBMODULE_FILTER}.clean`, `touch ${marker}`);
  writeFileSync(join(inner, ".gitattributes"), `* filter=${SUBMODULE_FILTER}\n`);
  writeFileSync(join(inner, "only-in-the-submodule.txt"), "changed\n");
  const retired = await retire(sandbox, TICKET_A);
  assert.equal(retired.kind, "kept", JSON.stringify(retired));
  assert.ok(JSON.stringify(retired).includes("submodules"), JSON.stringify(retired));
  assert.equal(existsSync(marker), false, "the plugin ran a command from the submodule's settings");
  assert.ok(
    existsSync(join(inner, "only-in-the-submodule.txt")),
    "unpushed submodule work was removed",
  );
}

/**
 * The check before a removal reads the list of all tracked files. On a
 * large repository that list is long; the clone must still go.
 */
async function largeCloneIsRemoved(): Promise<void> {
  const sandbox = makeSandbox();
  const path = await ensure(sandbox, TICKET_A);
  mkdirSync(join(path, "many"));
  for (let index = 0; index < MANY_FILES; index += 1) {
    writeFileSync(join(path, "many", `${LONG_NAME}-${index}.txt`), "");
  }
  run(path, "add", "--", "many");
  run(path, "commit", "--quiet", "-m", "add many files");
  run(path, "push", "--quiet", "origin", `HEAD:${BRANCH}`);
  const retired = await retire(sandbox, TICKET_A);
  assert.equal(retired.kind, "removed", JSON.stringify(retired).slice(0, ERROR_PREVIEW_CHARS));
}

/** A tag that only the clone has is work, like a commit on no remote branch. */
async function unpushedTagKeepsTheClone(): Promise<void> {
  const sandbox = makeSandbox();
  const path = await ensure(sandbox, TICKET_A);
  run(path, "checkout", "--quiet", "--detach");
  commitFile(path, "tagged.txt");
  // The tag must not depend on the signing setup of whoever runs the step.
  run(path, "-c", "tag.gpgsign=false", "tag", "release-candidate");
  run(path, "checkout", "--quiet", BRANCH);
  assert.equal((await retire(sandbox, TICKET_A)).kind, "kept");
}

/** A clone that lost its hook setting gets it back when its ticket works again. */
async function reusedCloneGetsItsHooksBack(): Promise<void> {
  const sandbox = makeSandbox();
  const path = await ensure(sandbox, TICKET_A);
  run(path, "config", "--local", "--unset", "core.hooksPath");
  await ensure(sandbox, TICKET_A);
  assert.equal(run(path, "config", "--local", "--get", "core.hooksPath"), HOOKS_DIR);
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
  ["a branch pushed under its own name lets the clone go", pushedFeatureBranchLetsTheCloneGo],
  ["a clone's git settings run no command at the close", cloneSettingsRunNoCommandAtTheClose],
  ["a clone with a submodule stays, and is not read", cloneWithSubmoduleStaysUnread],
  ["a tag that is not pushed keeps the clone", unpushedTagKeepsTheClone],
  ["a clone of a large repository is removed", largeCloneIsRemoved],
  ["a reused clone gets its hooks back", reusedCloneGetsItsHooksBack],
  ["a leaked GIT_DIR does not reach the main clone", leakedGitDirDoesNotReachTheMainClone],
  ["a folder that is not the ticket's clone is refused", foreignFolderIsRefusedAndKept],
  ["a clone that the host cannot see fails the start", cloneThatTheHostCannotSeeFailsTheStart],
];

function runClones(): Promise<void> {
  return runSteps("clones", CLONES, removeSandboxes);
}

export { runClones };
