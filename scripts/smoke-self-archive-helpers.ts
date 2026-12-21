/**
 * Shared self-archive helpers used by `scripts/smoke-self-archive.ts` and
 * `scripts/smoke-self-archive-recovery.ts`.
 */

import assert from "node:assert/strict";
import { SESSION_IDLE_PROMPT, TOOL_ARCHIVE_SELF } from "../src/constants.ts";
import { ORCHESTRATOR_ID, type Race, startRace } from "./smoke-race-host.ts";
import { messagesSentTo, sessionArchived } from "./smoke-race-queries.ts";
import { FIRST_TICKET_ID, isToolError, pause, textOf, waitUntil } from "./smoke-support.ts";
import { closeByUser } from "./smoke-ticket-steps.ts";

const ARCHIVE = "threads.archive";
const UNARCHIVE = "threads.unarchive";
const NOTICE_SETTLE_MS = 30;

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

export {
  ARCHIVE,
  archiveSelf,
  isArchived,
  oneIdleRequest,
  selfArchivedThread,
  staysSilent,
  UNARCHIVE,
  userCloses,
};
