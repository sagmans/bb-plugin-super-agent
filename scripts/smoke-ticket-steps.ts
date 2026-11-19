/**
 * Moves the first ticket of a fake host through its turns. The race,
 * routing and resume steps share these moves, so each step shows only the
 * rule it proves.
 */

import assert from "node:assert/strict";
import { TOOL_MESSAGE, TOOL_REPORT } from "../src/constants.ts";
import { endTurn, ORCHESTRATOR_ID, type Race, startRace, workerId } from "./smoke-race-host.ts";
import { openStages } from "./smoke-race-queries.ts";
import { FIRST_TICKET_ID, isToolError, textOf } from "./smoke-support.ts";

/** A result that is its own summary, so nothing waits for review. */
const ANSWER = "The answer is 42.";
/** Where a worker says its result is, when there is something to review. */
const DELIVERY = "branch dark-mode";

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

export { ANSWER, DELIVERY, followUp, reportAndEndTurn, ticketThatClosedItself };
