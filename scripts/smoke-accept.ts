/**
 * Accept finishes a ticket's Linear issues before it closes: the user
 * clicks Accept as in the Triage Inbox (the `ticket_close` RPC), and the
 * offline recording bridge plays Linear, so each step shows which issue
 * states let the ticket close and which send it back to its worker.
 */
import assert from "node:assert/strict";
import { NOTE_ACCEPT_HELD, NOTE_ACCEPTED } from "../src/constants.ts";
import type { LinearIssueState } from "../src/linear-bridge.ts";
import { disposeRaces, type Race, SPARE_SLOTS, startRace, workerId } from "./smoke-race-host.ts";
import {
  messagesSentTo,
  openStages,
  openTickets,
  orchestratorMessages,
  threadCalls,
} from "./smoke-race-queries.ts";
import { FIRST_TICKET_ID, isToolError, runSteps, type Step, textOf } from "./smoke-support.ts";
import { DELIVERY, followUp, reportAndEndTurn } from "./smoke-ticket-steps.ts";

const TRACKING_ON = { linearTracking: true };
const ISSUE = "ASG-601";
/** A team's own column name; it must reach the user but never the worker's prompt. */
const IN_REVIEW: LinearIssueState = { name: "In Review", type: "started" };
const DONE: LinearIssueState = { name: "Done", type: "completed" };
const CANCELED: LinearIssueState = { name: "Won't do", type: "canceled" };
const READY_TO_REVIEW = { state: "ready", summary: "Shipped.", delivery: DELIVERY };
const ARCHIVE = "threads.archive";
const WORKER = workerId(1);

/** A ticket linked to `ISSUE` whose worker reported a result to review. */
async function readyTicket(settings: Record<string, unknown> = TRACKING_ON): Promise<Race> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS, settings });
  const dispatched = await race.dispatchRequest({
    title: "Fix login",
    request: "Fix the login loop.",
    issues: [ISSUE],
  });
  assert.equal(isToolError(dispatched), false, textOf(dispatched));
  await reportAndEndTurn(race, READY_TO_REVIEW);
  assert.deepEqual(await openStages(race.harness), { [FIRST_TICKET_ID]: "ready" });
  return race;
}

/** What the inbox learns from one close request. */
type CloseOutcome = "closed" | "accepted";

/**
 * The user's Accept (or Close anyway, with `force`), through the same RPC
 * the inbox buttons call, checked against the outcome the RPC reports.
 */
async function accept(race: Race, expected: CloseOutcome, force = false): Promise<void> {
  const result = (await race.harness.callRpc("ticket_close", {
    ticketId: FIRST_TICKET_ID,
    force,
  })) as { closed: boolean; accepted: boolean };
  assert.deepEqual(
    result,
    { closed: expected === "closed", accepted: expected === "accepted" },
    "the RPC reported the wrong outcome",
  );
}

/** Finish requests the worker got: the messages sent to it after its first turn. */
const finishRequests = (race: Race) =>
  messagesSentTo(race.harness, WORKER).filter((text) => text.includes("The user accepted"));

async function acceptWithFinishedIssuesClosesAtOnce(): Promise<void> {
  for (const state of [DONE, CANCELED]) {
    // biome-ignore lint/performance/noAwaitInLoops: each state needs its own fresh host, run one by one for readable failures.
    const race = await readyTicket();
    race.linearCalls.states.set(ISSUE, state);
    await accept(race, "closed");
    assert.deepEqual(await openStages(race.harness), {}, `${state.type} issue kept ticket open`);
    assert.equal(finishRequests(race).length, 0, "a finished issue still asked the worker");
    assert.equal(threadCalls(race.harness, ARCHIVE, WORKER), 1, "worker was not archived");
  }
}

async function acceptWithOpenIssueAsksWorkerThenClosesOnReady(): Promise<void> {
  const race = await readyTicket();
  race.linearCalls.states.set(ISSUE, IN_REVIEW);
  await accept(race, "accepted");
  const ticket = (await openTickets(race.harness))[FIRST_TICKET_ID];
  assert.equal(ticket?.stage, "working", "an unfinished issue did not send the ticket back");
  assert.equal(threadCalls(race.harness, ARCHIVE, WORKER), 0, "worker archived before issue done");
  const [request] = finishRequests(race);
  assert.ok(request?.includes(`${ISSUE} (started)`), "worker was not told which issue is open");
  assert.ok(!request.includes(IN_REVIEW.name), "an untrusted Linear state name reached the worker");

  race.linearCalls.states.set(ISSUE, DONE);
  await reportAndEndTurn(race, READY_TO_REVIEW);
  assert.deepEqual(await openStages(race.harness), {}, "ready after finishing did not close");
  assert.equal(threadCalls(race.harness, ARCHIVE, WORKER), 1, "worker was not archived on close");
  assert.ok(
    orchestratorMessages(race.harness).some((text) => text.includes(NOTE_ACCEPTED)),
    "the user did not hear that the accepted ticket closed",
  );
}

async function readyWithIssueStillOpenStaysOpenWithReason(): Promise<void> {
  const race = await readyTicket();
  race.linearCalls.states.set(ISSUE, IN_REVIEW);
  await accept(race, "accepted");
  // No delivery: on its own this report would close the ticket.
  await reportAndEndTurn(race, { state: "ready", summary: "Done, I think." });
  const held = (await openTickets(race.harness))[FIRST_TICKET_ID];
  assert.equal(held?.stage, "ready", "an unfinished issue let the ticket close");
  assert.ok(held.acceptHold?.includes(`${ISSUE} is ${IN_REVIEW.name}`), "no reason shown");
  assert.equal(threadCalls(race.harness, ARCHIVE, WORKER), 0, "held ticket's worker archived");
  assert.ok(
    orchestratorMessages(race.harness).some((text) => text.includes(NOTE_ACCEPT_HELD)),
    "the user was not told the accepted ticket stayed open",
  );

  await accept(race, "accepted");
  assert.equal(finishRequests(race).length, 2, "a second Accept did not ask the worker again");
  const again = (await openTickets(race.harness))[FIRST_TICKET_ID];
  assert.equal(again?.acceptHold, null, "the old reason stayed while the worker works");
}

async function questionWaitsAndUserWordsClearAcceptance(): Promise<void> {
  const race = await readyTicket();
  race.linearCalls.states.set(ISSUE, IN_REVIEW);
  await accept(race, "accepted");
  await reportAndEndTurn(race, {
    state: "question",
    summary: "Release notes are missing.",
    question: "Mark it Done without release notes?",
  });
  assert.deepEqual(await openStages(race.harness), { [FIRST_TICKET_ID]: "needs-answer" });

  const answered = await followUp(race, "Also add a test first.");
  assert.equal(isToolError(answered), false, textOf(answered));
  race.linearCalls.states.set(ISSUE, DONE);
  await reportAndEndTurn(race, READY_TO_REVIEW);
  assert.deepEqual(
    await openStages(race.harness),
    { [FIRST_TICKET_ID]: "ready" },
    "new work from the user closed without a new Accept",
  );
}

async function stopNeverReadsOrWaitsOnLinear(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS, settings: TRACKING_ON });
  await race.dispatchRequest({ title: "Fix login", request: "Fix it.", issues: [ISSUE] });
  race.linearCalls.states.set(ISSUE, IN_REVIEW);
  await accept(race, "closed");
  assert.deepEqual(await openStages(race.harness), {}, "Stop of working ticket did not close");
  assert.equal(race.linearCalls.stateReads.length, 0, "Stop read Linear");
}

async function trackingOffOrUnreadableClosesAtOnce(): Promise<void> {
  const off = await readyTicket({});
  off.linearCalls.states.set(ISSUE, IN_REVIEW);
  await accept(off, "closed");
  assert.deepEqual(await openStages(off.harness), {}, "tracking off kept ticket open");
  assert.equal(off.linearCalls.stateReads.length, 0, "tracking off still read Linear");

  // No state staged: the read fails, as in a Linear outage, and the close fails open.
  const outage = await readyTicket();
  await accept(outage, "closed");
  assert.deepEqual(await openStages(outage.harness), {}, "a Linear outage blocked the close");
  assert.deepEqual(outage.linearCalls.stateReads, [ISSUE], "Accept did not try to read Linear");
}

async function closeAnywayLeavesHeldIssuesAsTheyAre(): Promise<void> {
  const race = await readyTicket();
  race.linearCalls.states.set(ISSUE, IN_REVIEW);
  await accept(race, "accepted");
  // The worker leaves the issue open: it is a follow-up meant for later.
  await reportAndEndTurn(race, READY_TO_REVIEW);
  assert.notEqual((await openTickets(race.harness))[FIRST_TICKET_ID]?.acceptHold, null);
  const reads = race.linearCalls.stateReads.length;
  await accept(race, "closed", true);
  assert.deepEqual(await openStages(race.harness), {}, "Close anyway kept the ticket open");
  assert.equal(race.linearCalls.stateReads.length, reads, "Close anyway still read Linear");
  assert.equal(finishRequests(race).length, 1, "Close anyway asked the worker again");
  assert.equal(threadCalls(race.harness, ARCHIVE, WORKER), 1, "worker was not archived");
}

const STEPS: readonly Step[] = [
  ["accept with finished issues closes at once", acceptWithFinishedIssuesClosesAtOnce],
  [
    "accept with an open issue asks the worker, then closes on ready",
    acceptWithOpenIssueAsksWorkerThenClosesOnReady,
  ],
  [
    "ready with the issue still open stays open with a reason",
    readyWithIssueStillOpenStaysOpenWithReason,
  ],
  [
    "a question waits, and the user's new words clear acceptance",
    questionWaitsAndUserWordsClearAcceptance,
  ],
  ["stop never reads or waits on Linear", stopNeverReadsOrWaitsOnLinear],
  ["tracking off or unreadable Linear closes at once", trackingOffOrUnreadableClosesAtOnce],
  ["close anyway leaves held issues as they are", closeAnywayLeavesHeldIssuesAsTheyAre],
];

function runAccept(): Promise<void> {
  return runSteps("accept", STEPS, disposeRaces);
}

export { runAccept };
