/**
 * Per-task Super Agent session lifecycle & migration scenarios: manual
 * archive/unarchive + CLI commands, transient archive failure preserving
 * notices + archive-during-backoff stopping retries, legacy state migration
 * backfilling ticket ownership without cross-session leakage, `ensure`
 * fallback to surviving active sessions, and isolated session deletion.
 */

import assert from "node:assert/strict";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { pluginWith } from "../server.ts";
import {
  CLI_COMMAND_ARCHIVE,
  CLI_COMMAND_NEW,
  CLI_COMMAND_STATUS,
  CLI_COMMAND_UNARCHIVE,
  CLI_JSON_FLAG,
  STATE_KV_KEY,
} from "../src/constants.ts";
import type { InboxState } from "../src/rpc.ts";
import { newNoticeKey } from "../src/untrusted.ts";
import {
  disposeRaces,
  endTurn,
  ORCHESTRATOR_ID,
  PROJECT_ID,
  REPLACEMENT_ORCHESTRATOR_ID,
  SPARE_SLOTS,
  startRace,
  TURN_ENDED_STATUS,
  workerId,
} from "./smoke-race-host.ts";
import { messagesSentTo, threadCalls } from "./smoke-race-queries.ts";
import {
  FIRST_TICKET_ID,
  isToolError,
  PLUGIN_ID,
  pause,
  runSteps,
  type Step,
  textOf,
} from "./smoke-support.ts";
import { DELIVERY, reportAndEndTurn } from "./smoke-ticket-steps.ts";

const LEGACY_ORCHESTRATOR_ID = "thr_legacy_single_chat";
/** Poll budget for the un-awaited load-time conceal pass against the fake host. */
const CONCEAL_POLL_MS = 5;
const CONCEAL_POLL_ATTEMPTS = 200;
const SECOND_SESSION_ID = "thr_session_second";
const THIRD_SESSION_ID = "thr_session_third";
const PERSONAL_PROJECT_ID = "proj_lifecycle_personal";
const LEGACY_TIMESTAMP = 1000;
const RETRY_BASE_MS = 20;
const RETRY_SETTLE_MS = 60;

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

async function manualArchiveUnarchiveAndCliLifecycle(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS });
  const created = await race.harness.runCli([
    CLI_COMMAND_NEW,
    "Investigate flaky test",
    CLI_JSON_FLAG,
  ]);
  assert.equal(created.exitCode, 0, created.stderr);
  const { threadId } = JSON.parse(String(created.stdout)) as { threadId: string };

  assert.equal(isToolError(await race.dispatch("Flaky test", threadId)), false);
  const archived = (await race.harness.callRpc("session_archive", { threadId })) as { ok: boolean };
  assert.equal(archived.ok, true);
  assert.equal(threadCalls(race.harness, "threads.archive", threadId), 1);

  await reportAndEndTurn(
    race,
    { state: "ready", summary: "Found flake.", delivery: DELIVERY },
    workerId(1),
  );
  assert.equal(messagesSentTo(race.harness, threadId).length, 0);

  const unarchived = await race.harness.runCli([CLI_COMMAND_UNARCHIVE, threadId, CLI_JSON_FLAG]);
  assert.equal(unarchived.exitCode, 0, unarchived.stderr);
  let inbox = (await race.harness.callRpc("inbox_state", null)) as InboxState;
  assert.equal(inbox.sessions.find((session) => session.threadId === threadId)?.archivedAt, null);

  await race.harness.emitThreadEvent("thread.archived", {
    thread: makeThreadResponse({ id: threadId }),
  });
  inbox = (await race.harness.callRpc("inbox_state", null)) as InboxState;
  assert.notEqual(
    inbox.sessions.find((session) => session.threadId === threadId)?.archivedAt,
    null,
  );

  await race.harness.emitThreadEvent("thread.active", {
    thread: makeThreadResponse({ id: threadId }),
  });
  inbox = (await race.harness.callRpc("inbox_state", null)) as InboxState;
  assert.equal(inbox.sessions.find((session) => session.threadId === threadId)?.archivedAt, null);

  const cliArchive = await race.harness.runCli([CLI_COMMAND_ARCHIVE, threadId, CLI_JSON_FLAG]);
  assert.equal(cliArchive.exitCode, 0, cliArchive.stderr);
  const status = await race.harness.runCli([CLI_COMMAND_STATUS, CLI_JSON_FLAG]);
  assert.equal(status.exitCode, 0);
  const parsed = JSON.parse(String(status.stdout)) as { sessions: { threadId: string }[] };
  assert.ok(parsed.sessions.some((session) => session.threadId === threadId));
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

/** Polls until `ready` holds, so the un-awaited load-time pass is observed without a fixed sleep. */
async function eventually(ready: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < CONCEAL_POLL_ATTEMPTS && !ready(); attempt += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: polling must wait between checks.
    await pause(CONCEAL_POLL_MS);
  }
}

/** A pre-upgrade chat was a visible, pinned bb thread; load must hide and unpin it, and only it. */
async function loadConcealsOnlyTheLegacyPinnedThread(): Promise<void> {
  const { bb, harness } = makeLifecycleHost({
    get: threadFixture({ visibility: "visible", pinnedAt: LEGACY_TIMESTAMP }),
    update: () => ({}),
    unpin: () => ({}),
  });
  try {
    await bb.storage.kv.set(STATE_KV_KEY, migratedStateWithNewSession());
    await pluginWith({ noticeCoalesceMs: 0 })(bb);
    await eventually(() => harness.sdk.callsTo("threads.update").length > 0);
    assert.equal(threadCalls(harness, "threads.unpin", LEGACY_ORCHESTRATOR_ID), 1);
    const updates = harness.sdk.callsTo("threads.update") as [
      { threadId: string; visibility?: string },
    ][];
    assert.deepEqual(
      updates.map(([args]) => args),
      [{ threadId: LEGACY_ORCHESTRATOR_ID, visibility: "hidden" }],
    );
    assert.equal(threadCalls(harness, "threads.get", SECOND_SESSION_ID), 0);
  } finally {
    await harness.dispose();
  }
}

/** A legacy chat already hidden needs no change; one bb deleted is dropped from the store. */
async function loadSkipsHiddenAndDropsDeletedLegacyThread(): Promise<void> {
  const hidden = makeLifecycleHost({
    get: threadFixture({ visibility: "hidden", pinnedAt: null }),
  });
  try {
    await hidden.bb.storage.kv.set(STATE_KV_KEY, legacyStoredState());
    await pluginWith({ noticeCoalesceMs: 0 })(hidden.bb);
    await eventually(() => hidden.harness.sdk.callsTo("threads.get").length > 0);
    await pause(CONCEAL_POLL_MS);
    assert.equal(hidden.harness.sdk.callsTo("threads.update").length, 0);
    assert.equal(hidden.harness.sdk.callsTo("threads.unpin").length, 0);
  } finally {
    await hidden.harness.dispose();
  }

  const deleted = makeLifecycleHost({
    get: threadFixture({ visibility: "visible", pinnedAt: LEGACY_TIMESTAMP, deleted: true }),
  });
  try {
    await deleted.bb.storage.kv.set(STATE_KV_KEY, legacyStoredState());
    await pluginWith({ noticeCoalesceMs: 0 })(deleted.bb);
    const sessionsLeft = async () =>
      ((await deleted.harness.callRpc("inbox_state", null)) as InboxState).sessions.length;
    for (let attempt = 0; attempt < CONCEAL_POLL_ATTEMPTS; attempt += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: polling must wait between checks.
      if ((await sessionsLeft()) === 0) {
        break;
      }
      await pause(CONCEAL_POLL_MS);
    }
    assert.equal(await sessionsLeft(), 0);
    assert.equal(deleted.harness.sdk.callsTo("threads.update").length, 0);
  } finally {
    await deleted.harness.dispose();
  }
}

async function archiveTransientErrorPreservesNoticesAndBackoffStopsOnArchive(): Promise<void> {
  let failArchive = true;
  let sendAttempts = 0;
  const { bb, harness } = makeLifecycleHost({
    archive: () => {
      if (failArchive) {
        throw new Error("transient network error");
      }
      return {};
    },
    send: () => {
      sendAttempts += 1;
      if (sendAttempts === 1) {
        throw new Error("transient send failure");
      }
      return {};
    },
  });
  try {
    await bb.storage.kv.set(STATE_KV_KEY, legacyStoredState());
    await pluginWith({ noticeCoalesceMs: 0, noticeRetryBaseMs: RETRY_BASE_MS })(bb);

    await harness.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ id: LEGACY_ORCHESTRATOR_ID }),
    });
    const idlePromise = harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: workerId(1) }),
      lastAssistantText: "Done.",
    });
    const failedArchive = (await harness.callRpc("session_archive", {
      threadId: LEGACY_ORCHESTRATOR_ID,
    })) as { ok: boolean };
    assert.equal(failedArchive.ok, false);
    await idlePromise;

    await endTurn(harness, LEGACY_ORCHESTRATOR_ID);
    assert.equal(sendAttempts, 1, "buffered notice was dropped after transient archive error");
    failArchive = false;
    const archived = (await harness.callRpc("session_archive", {
      threadId: LEGACY_ORCHESTRATOR_ID,
    })) as { ok: boolean };
    assert.equal(archived.ok, true);
    await pause(RETRY_SETTLE_MS);
    assert.equal(sendAttempts, 1, "retry loop woke an archived session after backoff");
  } finally {
    await harness.dispose();
  }
}

async function ensureFallsBackToSurvivingActiveSession(): Promise<void> {
  const archivedThreads = new Set<string>();
  const ids = [ORCHESTRATOR_ID, REPLACEMENT_ORCHESTRATOR_ID, THIRD_SESSION_ID];
  const { bb, harness } = makeLifecycleHost({
    spawn: () => ({ id: ids.shift() ?? THIRD_SESSION_ID, status: "starting" }),
    get: ({ threadId }: { threadId: string }) => ({
      id: threadId,
      status: TURN_ENDED_STATUS,
      archivedAt: archivedThreads.has(threadId) ? LEGACY_TIMESTAMP : null,
      deletedAt: null,
    }),
  });
  try {
    await pluginWith({})(bb);
    const first = (await harness.callRpc("session_create", { prompt: "Session one" })) as {
      threadId: string;
    };
    const second = (await harness.callRpc("session_create", { prompt: "Session two" })) as {
      threadId: string;
    };
    archivedThreads.add(second.threadId);
    const ensured = (await harness.callRpc("ensure_orchestrator", null)) as { threadId: string };
    assert.equal(ensured.threadId, first.threadId);
    assert.equal(harness.sdk.callsTo("threads.spawn").length, 2);
  } finally {
    await harness.dispose();
  }
}

async function deletingOneSessionPreservesOthers(): Promise<void> {
  const race = await startRace({
    maxWorkers: SPARE_SLOTS,
    respawnOrchestrator: () => Promise.resolve({ id: THIRD_SESSION_ID, status: TURN_ENDED_STATUS }),
  });
  const second = (await race.harness.callRpc("session_create", {
    prompt: "Independent session",
  })) as { threadId: string };
  assert.equal(second.threadId, THIRD_SESSION_ID);

  await race.harness.emitThreadEvent("thread.deleted", {
    thread: makeThreadResponse({ id: ORCHESTRATOR_ID }),
  });
  assert.equal(isToolError(await race.dispatch("Should fail", ORCHESTRATOR_ID)), true);
  const surviving = await race.dispatch("Survives", THIRD_SESSION_ID);
  assert.equal(isToolError(surviving), false, textOf(surviving));
}

const STEPS: readonly Step[] = [
  [
    "manual archive/unarchive, host events, follow-up auto-unarchive, and CLI commands work",
    manualArchiveUnarchiveAndCliLifecycle,
  ],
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
  [
    "transient archive error preserves buffered notices and archiving stops backoff retries",
    archiveTransientErrorPreservesNoticesAndBackoffStopsOnArchive,
  ],
  [
    "ensure_orchestrator falls back to surviving active sessions before spawning a new one",
    ensureFallsBackToSurvivingActiveSession,
  ],
  [
    "deleting one session revokes only that session while others keep working",
    deletingOneSessionPreservesOthers,
  ],
];

function runSessionsLifecycle(): Promise<void> {
  return runSteps("sessions-lifecycle", STEPS, disposeRaces);
}

export { runSessionsLifecycle };
