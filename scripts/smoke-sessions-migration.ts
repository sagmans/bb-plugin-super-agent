/**
 * Legacy state migration and host-fixture helpers extracted from
 * `scripts/smoke-sessions-lifecycle.ts`.
 */

import assert from "node:assert/strict";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { pluginWith } from "../server.ts";
import {
  LEGACY_CONCEAL_CHECKED_LOG,
  SESSION_VISIBILITY_HIDDEN,
  SESSION_VISIBILITY_VISIBLE,
  STATE_KV_KEY,
} from "../src/constants.ts";
import type { InboxState } from "../src/rpc.ts";
import { newNoticeKey } from "../src/untrusted.ts";
import { PROJECT_ID, SPARE_SLOTS, workerId } from "./smoke-race-host.ts";
import { messagesSentTo, threadCalls } from "./smoke-race-queries.ts";
import { FIRST_TICKET_ID, PLUGIN_ID, type Step, waitUntil } from "./smoke-support.ts";

const LEGACY_ORCHESTRATOR_ID = "thr_legacy_single_chat";
const SECOND_SESSION_ID = "thr_session_second";
const PERSONAL_PROJECT_ID = "proj_lifecycle_personal";
const LEGACY_TIMESTAMP = 1000;

function legacyStoredState() {
  return {
    version: 1,
    orchestratorThreadId: LEGACY_ORCHESTRATOR_ID,
    nextSeq: 2,
    noticeKey: newNoticeKey(),
    tickets: [
      {
        id: FIRST_TICKET_ID,
        title: "Legacy ticket",
        request: "Legacy request",
        note: null,
        projectId: PROJECT_ID,
        projectName: "legacy-repo",
        createdProject: false,
        useWorktree: false,
        workerThreadId: workerId(1),
        stage: "working",
        summary: null,
        question: null,
        delivery: null,
        issue: null,
        issues: [],
        outcome: null,
        pendingStage: "ready",
        keepOpen: false,
        createdAt: LEGACY_TIMESTAMP,
        updatedAt: LEGACY_TIMESTAMP,
      },
    ],
  };
}

function makeLifecycleHost(threads: Record<string, unknown>) {
  return createFakePluginHost({
    pluginId: PLUGIN_ID,
    settings: { maxConcurrentWorkers: SPARE_SLOTS },
    sdk: {
      projects: { list: () => [{ id: PERSONAL_PROJECT_ID, kind: "personal", sources: [] }] },
      threads: {
        get: ({ threadId }: { threadId: string }) => ({
          id: threadId,
          status: "active",
          archivedAt: null,
          deletedAt: null,
        }),
        send: () => ({}),
        archive: () => ({}),
        context: () => ({ usage: null }),
        ...threads,
      },
    },
  });
}

async function legacyMigrationBackfillsOwnershipAndStopsLeakage(): Promise<void> {
  const { bb, harness } = makeLifecycleHost({
    spawn: () => ({ id: SECOND_SESSION_ID, status: "starting" }),
  });
  try {
    await bb.storage.kv.set(STATE_KV_KEY, legacyStoredState());
    await pluginWith({ noticeCoalesceMs: 0 })(bb);
    const inbox = (await harness.callRpc("inbox_state", null)) as InboxState;
    assert.equal(inbox.sessions[0]?.threadId, LEGACY_ORCHESTRATOR_ID);
    assert.equal(inbox.sessions[0]?.legacy, true);
    assert.equal(inbox.sessions[0]?.ticketCount, 1);
    assert.equal(inbox.open[0]?.orchestratorThreadId, LEGACY_ORCHESTRATOR_ID);

    const config = await harness.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ thread: { id: LEGACY_ORCHESTRATOR_ID } }),
    );
    assert.ok((config.instructions ?? "").includes("This Super Agent thread's tickets:"));

    await harness.callRpc("session_create", { prompt: "New unrelated task" });
    await harness.callRpc("session_archive", { threadId: LEGACY_ORCHESTRATOR_ID });
    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: workerId(1) }),
      lastAssistantText: "Legacy done.",
    });
    assert.equal(messagesSentTo(harness, LEGACY_ORCHESTRATOR_ID).length, 0);
    assert.equal(messagesSentTo(harness, SECOND_SESSION_ID).length, 0);
  } finally {
    await harness.dispose();
  }
}

/** Stored state with the migrated legacy chat beside one session this plugin spawned. */
function migratedStateWithNewSession() {
  const stored = legacyStoredState();
  return {
    ...stored,
    sessions: [
      {
        threadId: LEGACY_ORCHESTRATOR_ID,
        title: "Super Agent",
        createdAt: LEGACY_TIMESTAMP,
        updatedAt: LEGACY_TIMESTAMP,
        archivedAt: null,
        legacy: true,
      },
      {
        threadId: SECOND_SESSION_ID,
        title: "Newer task",
        createdAt: LEGACY_TIMESTAMP,
        updatedAt: LEGACY_TIMESTAMP,
        archivedAt: null,
        legacy: false,
      },
    ],
  };
}

/** A bb thread as `threads.get` returns it, with the fields the conceal pass reads. */
function threadFixture(fields: { visibility: string; pinnedAt: number | null; deleted?: boolean }) {
  return ({ threadId }: { threadId: string }) => ({
    id: threadId,
    status: "active",
    archivedAt: null,
    deletedAt: fields.deleted === true ? LEGACY_TIMESTAMP : null,
    visibility: fields.visibility,
    pinnedAt: fields.pinnedAt,
  });
}

/** True once the load-time pass logged its check of the legacy chat. */
function concealChecked(harness: { logEntries: readonly { message: string }[] }): boolean {
  return harness.logEntries.some((entry) => entry.message.startsWith(LEGACY_CONCEAL_CHECKED_LOG));
}

/** A pre-upgrade chat was a visible, pinned bb thread; load must hide and unpin it, and only it. */
async function loadConcealsOnlyTheLegacyPinnedThread(): Promise<void> {
  const { bb, harness } = makeLifecycleHost({
    get: threadFixture({ visibility: SESSION_VISIBILITY_VISIBLE, pinnedAt: LEGACY_TIMESTAMP }),
    update: () => ({}),
    unpin: () => ({}),
  });
  try {
    await bb.storage.kv.set(STATE_KV_KEY, migratedStateWithNewSession());
    await pluginWith({ noticeCoalesceMs: 0 })(bb);
    await waitUntil(() => concealChecked(harness), "legacy conceal check");
    assert.equal(threadCalls(harness, "threads.unpin", LEGACY_ORCHESTRATOR_ID), 1);
    const updates = harness.sdk.callsTo("threads.update") as [
      { threadId: string; visibility?: string },
    ][];
    assert.deepEqual(
      updates.map(([args]) => args),
      [{ threadId: LEGACY_ORCHESTRATOR_ID, visibility: SESSION_VISIBILITY_HIDDEN }],
    );
    assert.equal(threadCalls(harness, "threads.get", SECOND_SESSION_ID), 0);
  } finally {
    await harness.dispose();
  }
}

/** A legacy chat already hidden needs no change; one bb deleted is dropped from the store. */
async function loadSkipsHiddenAndDropsDeletedLegacyThread(): Promise<void> {
  const hidden = makeLifecycleHost({
    get: threadFixture({ visibility: SESSION_VISIBILITY_HIDDEN, pinnedAt: null }),
  });
  try {
    await hidden.bb.storage.kv.set(STATE_KV_KEY, legacyStoredState());
    await pluginWith({ noticeCoalesceMs: 0 })(hidden.bb);
    await waitUntil(() => concealChecked(hidden.harness), "hidden legacy conceal check");
    assert.equal(threadCalls(hidden.harness, "threads.get", LEGACY_ORCHESTRATOR_ID), 1);
    assert.equal(hidden.harness.sdk.callsTo("threads.update").length, 0);
    assert.equal(hidden.harness.sdk.callsTo("threads.unpin").length, 0);
  } finally {
    await hidden.harness.dispose();
  }

  const deleted = makeLifecycleHost({
    get: threadFixture({
      visibility: SESSION_VISIBILITY_VISIBLE,
      pinnedAt: LEGACY_TIMESTAMP,
      deleted: true,
    }),
  });
  try {
    await deleted.bb.storage.kv.set(STATE_KV_KEY, legacyStoredState());
    await pluginWith({ noticeCoalesceMs: 0 })(deleted.bb);
    await waitUntil(
      async () =>
        ((await deleted.harness.callRpc("inbox_state", null)) as InboxState).sessions.length === 0,
      "deleted legacy session dropped",
    );
    assert.equal(deleted.harness.sdk.callsTo("threads.update").length, 0);
    assert.equal(deleted.harness.sdk.callsTo("threads.unpin").length, 0);
  } finally {
    await deleted.harness.dispose();
  }
}

const SESSION_MIGRATION_STEPS: readonly Step[] = [
  [
    "legacy migration backfills ticket ownership and prevents cross-session notice leakage",
    legacyMigrationBackfillsOwnershipAndStopsLeakage,
  ],
  [
    "load hides and unpins only the legacy pinned Super Agent thread",
    loadConcealsOnlyTheLegacyPinnedThread,
  ],
  [
    "load leaves a hidden legacy thread alone and drops a deleted one",
    loadSkipsHiddenAndDropsDeletedLegacyThread,
  ],
];

export {
  LEGACY_ORCHESTRATOR_ID,
  LEGACY_TIMESTAMP,
  legacyStoredState,
  makeLifecycleHost,
  SESSION_MIGRATION_STEPS,
};
