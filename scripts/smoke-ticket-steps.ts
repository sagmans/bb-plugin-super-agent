/**
 * Moves the first ticket of a fake host through its turns. The race,
 * routing and resume steps share these moves, so each step shows only the
 * rule it proves.
 */

import assert from "node:assert/strict";
import { TOOL_MESSAGE, TOOL_REPORT } from "../src/constants.ts";
import type { LinearIssueState } from "../src/ticket-model.ts";
import {
  endTurn,
  ORCHESTRATOR_ID,
  type Race,
  SPARE_SLOTS,
  startRace,
  workerId,
} from "./smoke-race-host.ts";
import { openStages } from "./smoke-race-queries.ts";
import { FIRST_TICKET_ID, isToolError, textOf } from "./smoke-support.ts";

/** A result that is its own summary, so nothing waits for review. */
const ANSWER = "The answer is 42.";
/** Where a worker says its result is, when there is something to review. */
const DELIVERY = "branch dark-mode";

/** A team's own column name; it must reach the user but never the worker's prompt. */
const IN_REVIEW: LinearIssueState = { name: "In Review", type: "started" };
const DONE: LinearIssueState = { name: "Done", type: "completed" };
/** A report with something to review, so the ticket waits for the user's Accept. */
const READY_TO_REVIEW = { state: "ready", summary: "Shipped.", delivery: DELIVERY };

/** What the inbox learns from one close request. */
interface CloseAnswer {
  closed: boolean;
  accepted: boolean;
}

/** The user's Accept, Stop or Close anyway (`force`), through the RPC the inbox buttons call. */
function closeByUser(race: Race, ticketId = FIRST_TICKET_ID, force = false): Promise<CloseAnswer> {
  return race.harness.callRpc("ticket_close", { ticketId, force }) as Promise<CloseAnswer>;
}

/** A ticket linked to `issue` whose worker reported a result to review. */
async function readyTicket(issue: string, settings: Record<string, unknown>): Promise<Race> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS, settings });
  const dispatched = await race.dispatchRequest({
    title: "Fix login",
    request: "Fix the login loop.",
    issues: [issue],
  });
  assert.equal(isToolError(dispatched), false, textOf(dispatched));
  await reportAndEndTurn(race, READY_TO_REVIEW);
  assert.deepEqual(await openStages(race.harness), { [FIRST_TICKET_ID]: "ready" });
  return race;
}

/** A worker reports and ends its turn, which is when the report takes effect. */
async function reportAndEndTurn(
  race: Race,
  report: Record<string, unknown>,
  threadId = workerId(1),
): Promise<void> {
  const result = await race.harness.callAgentTool(TOOL_REPORT, report, { threadId });
  assert.equal(isToolError(result), false, textOf(result));
  await endTurn(race.harness, threadId);
}

function followUp(race: Race, text: string) {
  return race.harness.callAgentTool(
    TOOL_MESSAGE,
    { ticketId: FIRST_TICKET_ID, text },
    { threadId: ORCHESTRATOR_ID },
  );
}

/** Dispatches one ticket and lets its worker finish with nothing to review, so it closes itself. */
async function ticketThatClosedItself(options: Parameters<typeof startRace>[0]): Promise<Race> {
  const race = await startRace(options);
  await race.dispatch("a");
  await reportAndEndTurn(race, { state: "ready", summary: ANSWER });
  assert.deepEqual(await openStages(race.harness), {}, "a result with no delivery stayed open");
  return race;
}

export {
  ANSWER,
  closeByUser,
  DELIVERY,
  DONE,
  followUp,
  IN_REVIEW,
  READY_TO_REVIEW,
  readyTicket,
  reportAndEndTurn,
  ticketThatClosedItself,
};
