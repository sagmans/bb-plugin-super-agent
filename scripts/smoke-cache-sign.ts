/** Every state the Prompt Cache Timer shows has a sign in the Super Agent chat. */
import assert from "node:assert/strict";
import { CACHE_SIGN_CSS, CACHE_SIGNS } from "../lib/cache-sign.ts";
import { hiddenThreadRow } from "../lib/hidden-thread-row.ts";
import { runSteps, type Step } from "./smoke-support.ts";

const SHOWN_STATES = ["active", "warm", "expiring", "expired", "reset", "none"];

function everyStateHasOneSign(): Promise<void> {
  assert.deepEqual(new Set(Object.keys(CACHE_SIGNS)), new Set(SHOWN_STATES));
  for (const [state, sign] of Object.entries(CACHE_SIGNS)) {
    assert.ok(
      CACHE_SIGN_CSS.includes(`[data-cache-state="${state}"]::before { content: "${sign.icon}";`),
      `no rule for ${state}`,
    );
  }
  return Promise.resolve();
}

function workingWarmAndColdLookDifferent(): Promise<void> {
  const icons = ["active", "warm", "expiring", "expired"].map((state) => CACHE_SIGNS[state]?.icon);
  assert.equal(new Set(icons).size, icons.length);
  return Promise.resolve();
}

function rowFollowsTheThread(): Promise<void> {
  const row = hiddenThreadRow({
    id: "thr_chat",
    projectId: "proj_personal",
    title: null,
    titleFallback: "First words",
    parentThreadId: null,
    lifecycleOwnerThreadId: null,
    parentNotifications: "auto",
    sourceThreadId: null,
    sectionId: null,
    originKind: null,
    originPluginId: "super-agent",
    providerId: "claude-code",
    status: "active",
    pinnedAt: null,
    archivedAt: null,
    createdAt: 1,
    updatedAt: 2,
    lastReadAt: null,
    latestAttentionAt: 2,
    runtime: { displayStatus: "active" },
  });
  assert.equal(row.id, "thr_chat");
  assert.equal(row.status, "active");
  assert.equal(row.runtimeStatus, "active");
  assert.equal(row.displayTitle, "First words");
  assert.equal(row.isHidden, true);
  return Promise.resolve();
}

const STEPS: readonly Step[] = [
  ["every shown cache state has a sign", everyStateHasOneSign],
  ["a hidden chat's row carries its live status", rowFollowsTheThread],
  ["working, warm, cooling and cold look different", workingWarmAndColdLookDifferent],
];

function runCacheSign(): Promise<void> {
  return runSteps("cache sign", STEPS, async () => undefined);
}

export { runCacheSign };
