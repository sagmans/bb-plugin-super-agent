/**
 * Self-archive recovery, safety-check refusal, and ownership boundary smoke
 * steps extracted from `scripts/smoke-self-archive.ts`.
 */

import assert from "node:assert/strict";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import {
  ORCHESTRATOR_ID,
  type Race,
  REPLACEMENT_ORCHESTRATOR_ID,
  SPARE_SLOTS,
  startRace,
  workerId,
} from "./smoke-race-host.ts";
import { messagesSentTo, openStages, threadCalls } from "./smoke-race-queries.ts";
import {
  ARCHIVE,
  archiveSelf,
  isArchived,
  selfArchivedThread,
  UNARCHIVE,
  userCloses,
} from "./smoke-self-archive-helpers.ts";
import {
  FIRST_TICKET_ID,
  isToolError,
  SECOND_TICKET_ID,
  type Step,
  textOf,
  waitUntil,
} from "./smoke-support.ts";
import { READY_TO_REVIEW, reportAndEndTurn } from "./smoke-ticket-steps.ts";

/** bb's own words when it refuses to restore a thread; the tool must pass them on. */
const RESTORE_REFUSAL = "HTTP 503: bb is busy";

async function threadArchivesItselfAndComesBack(): Promise<void> {
  const race = await selfArchivedThread({ maxWorkers: SPARE_SLOTS });
  assert.equal(threadCalls(race.harness, ARCHIVE, ORCHESTRATOR_ID), 1, "bb was not asked");

  // bb's Undo.
  await race.harness.emitThreadEvent("thread.unarchived", {
    thread: makeThreadResponse({ id: ORCHESTRATOR_ID }),
  });
  assert.equal(await isArchived(race), false, "Undo did not bring the thread back");

  const again = await archiveSelf(race);
  assert.equal(isToolError(again), false, textOf(again));
  assert.equal(await isArchived(race), true, "the thread did not archive itself again");
  // The user's follow-up message starts a turn in the archived thread.
  await race.harness.emitThreadEvent("thread.active", {
    thread: makeThreadResponse({ id: ORCHESTRATOR_ID }),
  });
  assert.equal(await isArchived(race), false, "a follow-up did not bring the thread back");
}

/** A ticket resumed from the inbox needs its thread: the result must reach somebody. */
async function resumedTicketBringsItsThreadBack(): Promise<void> {
  const race = await selfArchivedThread({ maxWorkers: SPARE_SLOTS });
  const resumed = await race.harness.callRpc("ticket_reply", {
    ticketId: FIRST_TICKET_ID,
    text: "One more thing.",
  });
  assert.deepEqual(resumed, { delivered: true, reason: null });
  assert.equal(threadCalls(race.harness, UNARCHIVE, ORCHESTRATOR_ID), 1, "bb was not asked back");
  assert.equal(await isArchived(race), false, "the thread of a resumed ticket stayed archived");
  const before = messagesSentTo(race.harness, ORCHESTRATOR_ID).length;
  await reportAndEndTurn(race, READY_TO_REVIEW);
  assert.equal(
    messagesSentTo(race.harness, ORCHESTRATOR_ID).length,
    before + 1,
    "the result of the resumed ticket reached nobody",
  );
}

/** The thread dispatches after its own archive, in the same turn: it answers for a ticket again. */
async function dispatchFromAnArchivedThreadBringsItBack(): Promise<void> {
  const race = await selfArchivedThread({ maxWorkers: SPARE_SLOTS });
  const dispatched = await race.dispatch("b");
  assert.equal(isToolError(dispatched), false, textOf(dispatched));
  assert.equal(threadCalls(race.harness, UNARCHIVE, ORCHESTRATOR_ID), 1, "bb was not asked back");
  assert.equal(await isArchived(race), false, "a thread with an open ticket stayed archived");
  const before = messagesSentTo(race.harness, ORCHESTRATOR_ID).length;
  await reportAndEndTurn(race, READY_TO_REVIEW, workerId(2));
  await waitUntil(
    () => messagesSentTo(race.harness, ORCHESTRATOR_ID).length > before,
    "the result of the new ticket",
  );
}

async function threadWithOpenTicketsIsNeverArchived(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS });
  await race.dispatch("a");
  await race.dispatch("b");
  await userCloses(race, FIRST_TICKET_ID);
  const refused = await archiveSelf(race);
  assert.equal(isToolError(refused), true, "a thread with an open ticket archived itself");
  assert.ok(textOf(refused).includes(SECOND_TICKET_ID), "the refusal does not name the ticket");
  assert.equal(threadCalls(race.harness, ARCHIVE, ORCHESTRATOR_ID), 0, "bb was asked to archive");
  assert.equal(await isArchived(race), false, "the thread left the Active list");
  assert.deepEqual(await openStages(race.harness), { [SECOND_TICKET_ID]: "working" });
}

async function threadCanArchiveOnlyItself(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS });
  await race.dispatch("a");
  const fromWorker = await archiveSelf(race, workerId(1));
  assert.equal(isToolError(fromWorker), true, "a worker used the archive tool");

  const second = (await race.harness.callRpc("session_create", { prompt: "Other task" })) as {
    threadId: string;
  };
  assert.equal(second.threadId, REPLACEMENT_ORCHESTRATOR_ID);
  // Another thread names the first one; the tool has no such field.
  const aimed = await archiveSelf(race, second.threadId, { threadId: ORCHESTRATOR_ID });
  assert.equal(isToolError(aimed), false, textOf(aimed));
  assert.equal(
    threadCalls(race.harness, ARCHIVE, ORCHESTRATOR_ID),
    0,
    "one thread archived another",
  );
  assert.equal(await isArchived(race, ORCHESTRATOR_ID), false, "the named thread was archived");
  assert.equal(await isArchived(race, second.threadId), true, "the caller was not the target");

  // An archived thread is no longer an active session, so it cannot archive again.
  const twice = await archiveSelf(race, second.threadId);
  assert.equal(isToolError(twice), true, "an archived thread archived itself again");
}

/** A thread whose own archive, as bb runs it, lets the step open a ticket in that time. */
async function threadWithTicketOpenedDuringArchive(
  options: Partial<Parameters<typeof startRace>[0]> = {},
): Promise<{ race: Race; refused: unknown }> {
  let duringArchive: () => Promise<unknown> = () => Promise.resolve();
  const race = await startRace({
    maxWorkers: SPARE_SLOTS,
    archiveOrchestrator: () => duringArchive(),
    ...options,
  });
  await race.dispatch("a");
  await userCloses(race, FIRST_TICKET_ID);
  duringArchive = async () => {
    duringArchive = () => Promise.resolve();
    const dispatched = await race.dispatch("b");
    assert.equal(isToolError(dispatched), false, textOf(dispatched));
  };
  return { race, refused: await archiveSelf(race) };
}

async function ticketOpenedDuringTheArchiveBringsTheThreadBack(): Promise<void> {
  const { race, refused } = await threadWithTicketOpenedDuringArchive();
  assert.equal(isToolError(refused), true, "the archive held although a ticket opened in it");
  assert.equal(threadCalls(race.harness, UNARCHIVE, ORCHESTRATOR_ID), 1, "bb was not asked back");
  assert.equal(await isArchived(race), false, "a thread with an open ticket stayed archived");
  assert.deepEqual(await openStages(race.harness), { [SECOND_TICKET_ID]: "working" });
}

/** bb refuses to bring the thread back: the tool must say what state that left, not hide it. */
async function failedRestoreNamesTheStateItLeft(): Promise<void> {
  const { race, refused } = await threadWithTicketOpenedDuringArchive({
    unarchiveOrchestrator: () => Promise.reject(new Error(RESTORE_REFUSAL)),
  });
  assert.equal(isToolError(refused), true, "a failed restore passed as an archive");
  const text = textOf(refused);
  assert.ok(text.includes(SECOND_TICKET_ID), "the failure does not name the open ticket");
  assert.ok(text.includes(RESTORE_REFUSAL), "the failure does not say what went wrong");
  assert.deepEqual(await openStages(race.harness), { [SECOND_TICKET_ID]: "working" });
}

async function followUpOnAnOpenTicketLeavesAnArchivedThreadAlone(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS });
  await race.dispatch("a");
  // The user's own archive of a thread with an open ticket stays their choice.
  await race.harness.callRpc("session_archive", { threadId: ORCHESTRATOR_ID });
  const answered = await race.harness.callRpc("ticket_reply", {
    ticketId: FIRST_TICKET_ID,
    text: "Port 8080.",
  });
  assert.deepEqual(answered, { delivered: true, reason: null });
  assert.equal(threadCalls(race.harness, UNARCHIVE, ORCHESTRATOR_ID), 0, "the thread came back");
}

const SELF_ARCHIVE_RECOVERY_STEPS: readonly Step[] = [
  [
    "the thread archives itself, and Undo or a follow-up brings it back",
    threadArchivesItselfAndComesBack,
  ],
  ["a resumed ticket brings its thread back", resumedTicketBringsItsThreadBack],
  ["a dispatch from an archived thread brings it back", dispatchFromAnArchivedThreadBringsItBack],
  ["a thread with open tickets is never archived", threadWithOpenTicketsIsNeverArchived],
  ["a thread can archive only itself", threadCanArchiveOnlyItself],
  [
    "a ticket opened during the archive brings the thread back",
    ticketOpenedDuringTheArchiveBringsTheThreadBack,
  ],
  ["a failed restore names the state it left", failedRestoreNamesTheStateItLeft],
  [
    "a follow-up on an open ticket leaves an archived thread alone",
    followUpOnAnOpenTicketLeavesAnArchivedThreadAlone,
  ],
];

export { SELF_ARCHIVE_RECOVERY_STEPS };
