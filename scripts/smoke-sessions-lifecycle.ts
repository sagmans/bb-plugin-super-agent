/**
 * Per-task Super Agent session lifecycle scenarios: manual archive/unarchive,
 * CLI commands, transient archive failure preserving notices, archive-during-
 * backoff stopping retries, `ensure` fallback, and isolated deletion.
 * Legacy migration steps live in `scripts/smoke-sessions-migration.ts`.
 */

import assert from "node:assert/strict";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { pluginWith } from "../server.ts";
import {
  CLI_COMMAND_ARCHIVE,
  CLI_COMMAND_NEW,
  CLI_COMMAND_STATUS,
  CLI_COMMAND_UNARCHIVE,
  CLI_JSON_FLAG,
} from "../src/cli-constants.ts";
import { STATE_KV_KEY } from "../src/constants.ts";
import type { InboxState } from "../src/rpc.ts";
import {
  disposeRaces,
  endTurn,
  ORCHESTRATOR_ID,
  REPLACEMENT_ORCHESTRATOR_ID,
  SPARE_SLOTS,
  startRace,
  TURN_ENDED_STATUS,
  workerId,
} from "./smoke-race-host.ts";
import { messagesSentTo, threadCalls } from "./smoke-race-queries.ts";
import {
  LEGACY_ORCHESTRATOR_ID,
  LEGACY_TIMESTAMP,
  legacyStoredState,
  makeLifecycleHost,
  SESSION_MIGRATION_STEPS,
} from "./smoke-sessions-migration.ts";
import { isToolError, pause, runSteps, type Step, textOf } from "./smoke-support.ts";
import { DELIVERY, reportAndEndTurn } from "./smoke-ticket-steps.ts";

const THIRD_SESSION_ID = "thr_session_third";
const RETRY_BASE_MS = 20;
const RETRY_SETTLE_MS = 60;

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
  ...SESSION_MIGRATION_STEPS,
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
