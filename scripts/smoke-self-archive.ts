/**
 * A Super Agent thread archives itself when its last ticket closes. The
 * plugin only asks: the close of a thread's last open ticket sends that
 * thread a request to check whether it is finished, and the thread
 * decides. The scenarios play both sides: the user's closes through the
 * RPC the inbox buttons call, and the thread's decision through the
 * archive tool, which must refuse a thread that still has open tickets
 * and can never reach another thread.
 */
import assert from "node:assert/strict";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import {
  NOTE_ACCEPTED,
  NOTE_CLOSED_ON_REQUEST,
  NOTE_COMPLETED,
  SESSION_IDLE_PROMPT,
  TOOL_ARCHIVE_SELF,
  WORKER_ARCHIVED_REASON,
} from "../src/constants.ts";
import {
  ARCHIVED_LONG_AGO,
  disposeRaces,
  endTurn,
  ORCHESTRATOR_ID,
  type Race,
  REPLACEMENT_ORCHESTRATOR_ID,
  SPARE_SLOTS,
  startRace,
  workerId,
} from "./smoke-race-host.ts";
import { messagesSentTo, openStages, sessionArchived, threadCalls } from "./smoke-race-queries.ts";
import {
  FIRST_TICKET_ID,
  isToolError,
  pause,
  runSteps,
  SECOND_TICKET_ID,
  type Step,
  textOf,
  waitUntil,
} from "./smoke-support.ts";
import {
  ANSWER,
  closeByUser,
  DONE,
  IN_REVIEW,
  READY_TO_REVIEW,
  readyTicket,
  reportAndEndTurn,
} from "./smoke-ticket-steps.ts";

const ARCHIVE = "threads.archive";
const UNARCHIVE = "threads.unarchive";
const ISSUE = "ASG-701";
const TRACKING_ON = { linearTracking: true };
/** Long enough for a notice that nothing waits for to have been sent, were one on its way. */
const NOTICE_SETTLE_MS = 30;
const QUESTION = "Which port?";
/** bb's own words when it refuses to restore a thread; the tool must pass them on. */
const RESTORE_REFUSAL = "HTTP 503: bb is busy";

/** The user's Accept, Stop or Close anyway that must close the ticket. */
async function userCloses(race: Race, ticketId: string, force = false): Promise<void> {
  const { closed } = await closeByUser(race, ticketId, force);
  assert.equal(closed, true, `${ticketId} did not close`);
}

/** Notices a Super Agent thread got that ask it to check whether it is finished. */
const idleRequests = (race: Race, threadId = ORCHESTRATOR_ID) =>
  messagesSentTo(race.harness, threadId).filter((text) => text.includes(SESSION_IDLE_PROMPT));

/** The user's close does not wait for its notice, so a step waits for the request itself. */
async function oneIdleRequest(race: Race, what: string): Promise<string> {
  await waitUntil(() => idleRequests(race).length > 0, `the request after ${what}`);
  await pause(NOTICE_SETTLE_MS);
  const requests = idleRequests(race);
  assert.equal(requests.length, 1, `${what} asked more than once`);
  return requests[0] ?? "";
}

/** Nothing was sent to the thread since `before`, also after any late send had its time. */
async function staysSilent(race: Race, before: number, message: string): Promise<void> {
  await pause(NOTICE_SETTLE_MS);
  assert.equal(messagesSentTo(race.harness, ORCHESTRATOR_ID).length, before, message);
}

/** The thread's own decision to archive itself, as its agent makes it. */
const archiveSelf = (race: Race, threadId = ORCHESTRATOR_ID, input: Record<string, unknown> = {}) =>
  race.harness.callAgentTool(TOOL_ARCHIVE_SELF, input, { threadId });

const isArchived = (race: Race, threadId = ORCHESTRATOR_ID) =>
  sessionArchived(race.harness, threadId);

/** A thread whose only ticket the user closed, and that archived itself on the request. */
async function selfArchivedThread(options: Parameters<typeof startRace>[0]): Promise<Race> {
  const race = await startRace(options);
  await race.dispatch("a");
  await userCloses(race, FIRST_TICKET_ID);
  await oneIdleRequest(race, "the close of the only ticket");
  const archived = await archiveSelf(race);
  assert.equal(isToolError(archived), false, textOf(archived));
  assert.equal(await isArchived(race), true, "the thread stayed in the Active list");
  return race;
}

async function eachUserCloseOfTheLastTicketAsksTheThread(): Promise<void> {
  const stop = await startRace({ maxWorkers: SPARE_SLOTS });
  await stop.dispatch("a");
  await userCloses(stop, FIRST_TICKET_ID);
  const stopped = await oneIdleRequest(stop, "Stop of the last ticket");
  assert.ok(stopped.includes(NOTE_CLOSED_ON_REQUEST), "the request does not say why");
  assert.ok(
    stopped.split("\n")[0]?.includes(SESSION_IDLE_PROMPT),
    "the request is not on the plugin's own first line",
  );

  const accept = await readyTicket(ISSUE, {});
  await userCloses(accept, FIRST_TICKET_ID);
  await oneIdleRequest(accept, "Accept of the last ticket");

  const closeAnyway = await readyTicket(ISSUE, TRACKING_ON);
  closeAnyway.linearCalls.states.set(ISSUE, IN_REVIEW);
  await userCloses(closeAnyway, FIRST_TICKET_ID, true);
  await oneIdleRequest(closeAnyway, "Close anyway of the last ticket");

  let archivedAt: number | null = null;
  const workerArchived = await startRace({
    maxWorkers: SPARE_SLOTS,
    workerArchivedAt: () => archivedAt,
  });
  await workerArchived.dispatch("a");
  archivedAt = ARCHIVED_LONG_AGO;
  await workerArchived.harness.emitThreadEvent("thread.archived", {
    thread: makeThreadResponse({ id: workerId(1) }),
  });
  const viaWorker = await oneIdleRequest(workerArchived, "an archived worker thread");
  assert.ok(viaWorker.includes(WORKER_ARCHIVED_REASON), "the request does not say why");

  for (const race of [stop, accept, closeAnyway, workerArchived]) {
    assert.equal(
      threadCalls(race.harness, ARCHIVE, ORCHESTRATOR_ID),
      0,
      "the plugin archived the thread without the thread's own decision",
    );
    // biome-ignore lint/performance/noAwaitInLoops: independent hosts, read one by one for a readable failure.
    assert.equal(await isArchived(race), false, "the thread left the Active list by itself");
  }
}

async function closeWithAnotherTicketOpenStaysSilent(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS });
  await race.dispatch("a");
  await race.dispatch("b");
  const before = messagesSentTo(race.harness, ORCHESTRATOR_ID).length;
  await userCloses(race, FIRST_TICKET_ID);
  await staysSilent(race, before, "the user's own close took attention while a ticket was open");
  await userCloses(race, SECOND_TICKET_ID);
  await oneIdleRequest(race, "the last close");
}

/**
 * The request is decided when it is sent, not when the ticket closed: the
 * thread runs a turn at the close, and it dispatches again before the
 * turn ends, so it is needed and must hear nothing.
 */
async function ticketOpenedBeforeDeliveryCancelsTheRequest(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS });
  await race.dispatch("a");
  await race.harness.emitThreadEvent("thread.active", {
    thread: makeThreadResponse({ id: ORCHESTRATOR_ID }),
  });
  const before = messagesSentTo(race.harness, ORCHESTRATOR_ID).length;
  await userCloses(race, FIRST_TICKET_ID);
  await race.dispatch("b");
  await endTurn(race.harness, ORCHESTRATOR_ID);
  await staysSilent(race, before, "a thread with a new open ticket was told about the old close");
}

async function closesWithTheirOwnNoticeCarryTheRequest(): Promise<void> {
  const completed = await startRace({ maxWorkers: SPARE_SLOTS });
  await completed.dispatch("a");
  await completed.dispatch("b");
  await reportAndEndTurn(completed, { state: "ready", summary: ANSWER });
  assert.equal(idleRequests(completed).length, 0, "asked while another ticket was open");
  await reportAndEndTurn(completed, { state: "ready", summary: ANSWER }, workerId(2));
  const selfClosed = await oneIdleRequest(completed, "a self-closed last ticket");
  assert.ok(selfClosed.includes(NOTE_COMPLETED), "the result notice lost its own note");

  const accepted = await readyTicket(ISSUE, TRACKING_ON);
  accepted.linearCalls.states.set(ISSUE, IN_REVIEW);
  assert.equal((await closeByUser(accepted)).accepted, true, "the open issue did not hold it");
  assert.equal(idleRequests(accepted).length, 0, "asked while the accepted ticket was open");
  accepted.linearCalls.states.set(ISSUE, DONE);
  await reportAndEndTurn(accepted, READY_TO_REVIEW);
  const afterAccept = await oneIdleRequest(accepted, "an accepted last ticket");
  assert.ok(afterAccept.includes(NOTE_ACCEPTED), "the accepted notice lost its own note");
}

/**
 * A question waits for the thread's turn to end, and the user closes that
 * ticket meanwhile. The close is silent while another ticket is open, but
 * it must not take the waiting question with it.
 */
async function userCloseKeepsANoticeThatWaits(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS });
  await race.dispatch("a");
  await race.dispatch("b");
  await race.harness.emitThreadEvent("thread.active", {
    thread: makeThreadResponse({ id: ORCHESTRATOR_ID }),
  });
  const before = messagesSentTo(race.harness, ORCHESTRATOR_ID).length;
  await reportAndEndTurn(race, { state: "question", summary: ANSWER, question: QUESTION });
  await userCloses(race, FIRST_TICKET_ID);
  await endTurn(race.harness, ORCHESTRATOR_ID);
  await waitUntil(
    () => messagesSentTo(race.harness, ORCHESTRATOR_ID).length > before,
    "the notice that waited",
  );
  const heard = messagesSentTo(race.harness, ORCHESTRATOR_ID).slice(before);
  assert.equal(heard.length, 1, "the waiting notice was sent more than once");
  assert.ok(heard[0]?.includes(FIRST_TICKET_ID), "the notice is not about the closed ticket");
  assert.equal(idleRequests(race).length, 0, "asked while another ticket was open");
}

/** Pins the README's promise that `inbox-only` spends no chat turn, also for this request. */
async function quietModesSpendNoTurnAndImmediateModeAsks(): Promise<void> {
  const quiet = await startRace({
    maxWorkers: SPARE_SLOTS,
    settings: { orchestratorNoticeMode: "inbox-only" },
  });
  await quiet.dispatch("a");
  await userCloses(quiet, FIRST_TICKET_ID);
  await staysSilent(quiet, 0, "inbox-only sent a turn");

  const immediate = await startRace({
    maxWorkers: SPARE_SLOTS,
    settings: { orchestratorNoticeMode: "immediate" },
  });
  await immediate.dispatch("a");
  await immediate.dispatch("b");
  await userCloses(immediate, FIRST_TICKET_ID);
  await staysSilent(immediate, 0, "immediate mode told of a close with a ticket open");
  await userCloses(immediate, SECOND_TICKET_ID);
  await oneIdleRequest(immediate, "the last close in immediate mode");
}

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

const STEPS: readonly Step[] = [
  ["each user close of the last ticket asks the thread", eachUserCloseOfTheLastTicketAsksTheThread],
  ["a close with another ticket open stays silent", closeWithAnotherTicketOpenStaysSilent],
  [
    "a ticket opened before delivery cancels the request",
    ticketOpenedBeforeDeliveryCancelsTheRequest,
  ],
  ["closes with their own notice carry the request", closesWithTheirOwnNoticeCarryTheRequest],
  ["a user close keeps a notice that waits", userCloseKeepsANoticeThatWaits],
  [
    "inbox-only mode spends no turn, and immediate mode asks",
    quietModesSpendNoTurnAndImmediateModeAsks,
  ],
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

function runSelfArchive(): Promise<void> {
  return runSteps("self-archive", STEPS, disposeRaces);
}

export { runSelfArchive };
