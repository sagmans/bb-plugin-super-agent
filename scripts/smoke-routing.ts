/**
 * The routing rules taken from the dsh-superagent design. They prove that
 * the worker gets the user's own words and the router adds no requirements,
 * that a result waits for the user only when there is something to review,
 * and that a ticket with nothing for the user ends without a notice. The
 * resume of a closed ticket has its own steps in smoke-resume.ts.
 */

import assert from "node:assert/strict";
import {
  MAX_NOTE_WORDS,
  NOTE_COMPLETED,
  NOTICE_KEY_BYTES,
  TOOL_REPORT,
  TOOL_TICKETS,
} from "../src/constants.ts";
import {
  disposeRaces,
  endTurn,
  ONE_SLOT,
  ORCHESTRATOR_ID,
  PROJECT_ID,
  PROJECT_NAME,
  type Race,
  SPARE_SLOTS,
  startRace,
  workerId,
} from "./smoke-race-host.ts";
import {
  openStages,
  openTickets,
  orchestratorMessages,
  threadCalls,
} from "./smoke-race-queries.ts";
import {
  FIRST_TICKET_ID,
  isToolError,
  runSteps,
  SECOND_TICKET_ID,
  type Step,
  textOf,
} from "./smoke-support.ts";
import {
  ANSWER,
  DELIVERY,
  followUp,
  reportAndEndTurn,
  ticketThatClosedItself,
} from "./smoke-ticket-steps.ts";

/** Two paragraphs, so a rewrite that joins or trims lines would show. */
const USER_REQUEST = "Add a dark mode toggle.\n\nKeep the current colours as the default.";
const ROUTING_NOTE = "The user named this project two messages ago.";
/** One word more than a routing note may hold. */
const LONG_NOTE = Array.from({ length: MAX_NOTE_WORDS + 1 }, () => "word").join(" ");
/** How the ticket list shows a ticket by the way it ended; an open one shows only its stage. */
const COMPLETED_LABEL = "[done: completed]";
const DROPPED_LABEL = "[done: dropped]";
const STOPPED_LABEL = "[done: stopped]";
const WORKING_LABEL = "[working]";
/** The heading the worker prompt puts over a routing note. */
const ROUTING_NOTE_HEADING = "Routing note";
/** The user's message that retries a ticket whose launch failed. */
const RETRY_MESSAGE = "Try it again.";
/** What an earlier plugin version stored as the task text, before the request was forwarded. */
const STORED_BRIEF = "Rename the settings page.";
/** Any well-formed notice key; the stored state only needs one that loads. */
const STORED_NOTICE_KEY = "0".repeat(NOTICE_KEY_BYTES * 2);

/** The ticket list, as the orchestrator reads it. */
async function ticketList(race: Race): Promise<string> {
  return textOf(await race.harness.callAgentTool(TOOL_TICKETS, {}, { threadId: ORCHESTRATOR_ID }));
}

async function workerGetsTheUsersWords(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS });
  assert.equal(
    typeof race.orchestratorSpawns()[0]?.providerId,
    "string",
    "the orchestrator started without an explicit providerId",
  );
  const dispatched = await race.dispatchRequest({
    title: "Dark mode",
    request: USER_REQUEST,
    note: ROUTING_NOTE,
  });
  assert.equal(isToolError(dispatched), false, textOf(dispatched));
  const prompt = race.workerSpawns()[0]?.prompt ?? "";
  assert.equal(
    typeof race.workerSpawns()[0]?.providerId,
    "string",
    "the worker started without an explicit providerId",
  );
  assert.ok(prompt.includes(USER_REQUEST), "the worker did not get the user's words unchanged");
  assert.ok(
    prompt.indexOf(ROUTING_NOTE) > prompt.indexOf(USER_REQUEST),
    "the routing note was not kept apart, after the request",
  );
  await race.dispatch("b");
  const plain = race.workerSpawns()[1]?.prompt ?? "";
  assert.ok(plain.length > 0, "the second worker did not start");
  assert.ok(!plain.includes(ROUTING_NOTE_HEADING), "a ticket with no note got a note section");
}

async function longNoteIsRefused(): Promise<void> {
  const race = await startRace({ maxWorkers: ONE_SLOT });
  const refused = await race
    .dispatchRequest({ title: "Dark mode", request: USER_REQUEST, note: LONG_NOTE })
    .then(isToolError, () => true);
  assert.equal(refused, true, "a note long enough to hold requirements was accepted");
  assert.equal(race.workerSpawns().length, 0);
}

async function deliveryWaitsForReview(): Promise<void> {
  const race = await startRace({ maxWorkers: ONE_SLOT });
  await race.dispatch("a");
  await reportAndEndTurn(race, { state: "ready", summary: "Toggle added.", delivery: DELIVERY });
  const ticket = (await openTickets(race.harness))[FIRST_TICKET_ID];
  assert.equal(ticket?.stage, "ready");
  assert.equal(ticket?.delivery, DELIVERY);
  const [notice] = orchestratorMessages(race.harness);
  assert.ok(notice?.includes(JSON.stringify(DELIVERY)), "the notice did not carry the delivery");
  assert.equal(
    threadCalls(race.harness, "threads.archive", workerId(1)),
    0,
    "a result that waits for review lost its worker",
  );
}

async function resultWithNothingToReviewCloses(): Promise<void> {
  const race = await ticketThatClosedItself({ maxWorkers: ONE_SLOT });
  const notices = orchestratorMessages(race.harness);
  assert.equal(notices.length, 1, "the user was not told the result, or was told twice");
  assert.ok(notices[0]?.includes(NOTE_COMPLETED));
  assert.ok(
    threadCalls(race.harness, "threads.archive", workerId(1)) > 0,
    "the worker of a ticket that closed itself kept running",
  );
  const listed = await ticketList(race);
  assert.ok(listed.includes(COMPLETED_LABEL), `the ticket list hid how it ended:\n${listed}`);
  // The list is how the user still gets the result when the notice is lost.
  assert.ok(listed.includes(JSON.stringify(ANSWER)), `the ticket list hid the result:\n${listed}`);
}

async function listShowsTheEndingOnlyAfterTheEnd(): Promise<void> {
  const race = await startRace({ maxWorkers: ONE_SLOT });
  await race.dispatch("a");
  const report = { state: "dropped", summary: "Already done upstream." };
  const reported = await race.harness.callAgentTool(TOOL_REPORT, report, {
    threadId: workerId(1),
  });
  assert.equal(isToolError(reported), false, textOf(reported));
  const midTurn = await ticketList(race);
  assert.ok(midTurn.includes(WORKING_LABEL), `a running ticket showed an ending:\n${midTurn}`);
  await endTurn(race.harness, workerId(1));
  assert.ok((await ticketList(race)).includes(DROPPED_LABEL), "a dropped ticket is not listed");
  await race.dispatch("b");
  await race.harness.callRpc("ticket_close", { ticketId: SECOND_TICKET_ID });
  assert.ok((await ticketList(race)).includes(STOPPED_LABEL), "stopped work is not listed");
}

async function droppedTicketEndsQuietly(): Promise<void> {
  const race = await startRace({ maxWorkers: ONE_SLOT });
  await race.dispatch("a");
  await reportAndEndTurn(race, { state: "dropped", summary: "Already done upstream." });
  assert.deepEqual(await openStages(race.harness), {});
  assert.deepEqual(orchestratorMessages(race.harness), [], "a dropped ticket took attention");
  assert.ok(threadCalls(race.harness, "threads.archive", workerId(1)) > 0);
}

/**
 * State as an earlier version stored it: one failed ticket with none of
 * the later fields. `extra` adds fields a step wants the load to judge.
 */
function earlierVersionState(extra: Record<string, unknown> = {}) {
  return {
    version: 1,
    orchestratorThreadId: null,
    nextSeq: 2,
    noticeKey: STORED_NOTICE_KEY,
    tickets: [
      {
        id: FIRST_TICKET_ID,
        title: "Rename",
        brief: STORED_BRIEF,
        projectId: PROJECT_ID,
        projectName: PROJECT_NAME,
        createdProject: false,
        useWorktree: true,
        workerThreadId: null,
        stage: "failed",
        summary: "Could not start the worker.",
        question: null,
        pendingStage: null,
        createdAt: 1,
        updatedAt: 1,
        ...extra,
      },
    ],
  };
}

async function ticketFromEarlierVersionStillRuns(): Promise<void> {
  const race = await startRace({ maxWorkers: ONE_SLOT, storedState: earlierVersionState() });
  assert.equal((await openStages(race.harness))[FIRST_TICKET_ID], "failed");
  const retried = await followUp(race, RETRY_MESSAGE);
  assert.equal(isToolError(retried), false, textOf(retried));
  const prompt = race.workerSpawns()[0]?.prompt ?? "";
  assert.ok(prompt.includes(STORED_BRIEF), "the stored task text was lost in the upgrade");
  assert.deepEqual(
    race.cloneCalls.ensured.map(({ ticketId }) => ticketId),
    [FIRST_TICKET_ID],
    "a ticket stored for a worktree did not get a clone",
  );
}

const ROUTING: Step[] = [
  ["the worker gets the user's words, apart from the routing note", workerGetsTheUsersWords],
  ["a routing note over the word limit is refused", longNoteIsRefused],
  ["a result with a delivery waits for review", deliveryWaitsForReview],
  ["a result with nothing to review closes with one notice", resultWithNothingToReviewCloses],
  ["a dropped ticket ends without a notice", droppedTicketEndsQuietly],
  [
    "the ticket list shows how a ticket ended, only after it ended",
    listShowsTheEndingOnlyAfterTheEnd,
  ],
  ["a ticket stored by an earlier version still runs", ticketFromEarlierVersionStillRuns],
];

function runRouting(): Promise<void> {
  return runSteps("routing", ROUTING, disposeRaces);
}

export { earlierVersionState, runRouting };
