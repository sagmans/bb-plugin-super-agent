/**
 * The rules that came with regular worker threads. A thread with no
 * parent takes the permission mode its project last used, so every thread
 * the plugin starts must name its mode, and may only narrow it when the
 * provider lacks it.
 */

import assert from "node:assert/strict";
import { permissionModeOf } from "../src/settings.ts";
import {
  disposeRaces,
  GONE_STATUS,
  ONE_SLOT,
  REPLACEMENT_ORCHESTRATOR_ID,
  startRace,
  TURN_ENDED_STATUS,
} from "./smoke-race-host.ts";
import { openStages, openTickets } from "./smoke-race-queries.ts";
import { FIRST_TICKET_ID, runSteps, type Step } from "./smoke-support.ts";

/**
 * bb's modes, written out here and not read from the plugin's constants,
 * so a change of a default fails the step that names it.
 */
const MOST_RESTRICTED_MODE = "accept-edits";
const AUTOMATIC_MODE = "auto";
const WIDEST_MODE = "full";
/** A value no bb mode has, as a damaged or hand-edited setting could hold. */
const UNKNOWN_MODE = "root";
/** The setting names as the user reads them in bb; a refusal must show them. */
const WORKER_MODE_LABEL = "Worker permission mode";
const CHAT_MODE_LABEL = "Super Agent permission mode";
/** The code bb gives a request it refused before it made anything. */
const REQUEST_REFUSED_CODE = "invalid_request";
/** The code bb gives a call the plugin refused, as opposed to one that crashed. */
const REFUSAL_CODE = "conflict";
/** How a start failure that no mode can end begins; a mode refusal must not carry it too. */
const PLAIN_FAILURE_PREFIX = "Could not start";
/** A failure of bb that is no refusal: nothing says the request left nothing behind. */
const OUTAGE = "HTTP 503: bb is restarting";

/** How bb refuses a thread whose provider supports only `supported`. */
function modeRefusal(supported: readonly string[]): Error {
  return Object.assign(
    new Error(`HTTP 400: Provider pi only supports ${supported.join(", ")} permission mode.`),
    { code: REQUEST_REFUSED_CODE },
  );
}

/** A spawn as bb answers it for a provider that supports only `supported`. */
const providerWith =
  (supported: readonly string[]) =>
  (args: { permissionMode?: string }, id: string = REPLACEMENT_ORCHESTRATOR_ID) =>
    supported.includes(args.permissionMode ?? "")
      ? Promise.resolve({ id, status: "starting" })
      : Promise.reject(modeRefusal(supported));

const modesOf = (spawns: readonly { permissionMode?: string }[]) =>
  spawns.map((spawn) => spawn.permissionMode);

async function threadsStartInTheDefaultModes(): Promise<void> {
  const race = await startRace({ maxWorkers: ONE_SLOT });
  await race.dispatch("a");
  assert.equal(
    race.workerSpawns()[0]?.permissionMode,
    AUTOMATIC_MODE,
    "a worker took its mode from its project, not from the plugin",
  );
  assert.equal(
    race.orchestratorSpawns()[0]?.permissionMode,
    MOST_RESTRICTED_MODE,
    "the Super Agent chat does not start in bb's most restricted mode",
  );
}

async function threadsStartInTheModesTheSettingsName(): Promise<void> {
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    settings: {
      workerPermissionMode: MOST_RESTRICTED_MODE,
      orchestratorPermissionMode: WIDEST_MODE,
    },
  });
  await race.dispatch("a");
  assert.equal(race.workerSpawns()[0]?.permissionMode, MOST_RESTRICTED_MODE);
  assert.equal(race.orchestratorSpawns()[0]?.permissionMode, WIDEST_MODE);
}

async function unknownModeFallsBackToTheDefault(): Promise<void> {
  // bb refuses a value that is not an option of the setting, so the host
  // below cannot hand one to the plugin. The reader is checked by itself
  // as well: it is what stands between a damaged store and a spawn.
  assert.equal(permissionModeOf(UNKNOWN_MODE, AUTOMATIC_MODE), AUTOMATIC_MODE);
  assert.equal(permissionModeOf(undefined, MOST_RESTRICTED_MODE), MOST_RESTRICTED_MODE);
  assert.equal(permissionModeOf(WIDEST_MODE, AUTOMATIC_MODE), WIDEST_MODE);
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    settings: { workerPermissionMode: UNKNOWN_MODE, orchestratorPermissionMode: UNKNOWN_MODE },
  });
  await race.dispatch("a");
  assert.equal(
    race.workerSpawns()[0]?.permissionMode,
    AUTOMATIC_MODE,
    "a value that is no bb mode reached the worker spawn",
  );
  assert.equal(
    race.orchestratorSpawns()[0]?.permissionMode,
    MOST_RESTRICTED_MODE,
    "a value that is no bb mode reached the chat spawn",
  );
}

async function providerWithoutTheModeGetsNarrowerMode(): Promise<void> {
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    spawnWorker: providerWith([MOST_RESTRICTED_MODE, WIDEST_MODE]),
  });
  await race.dispatch("a");
  assert.deepEqual(
    modesOf(race.workerSpawns()),
    [AUTOMATIC_MODE, MOST_RESTRICTED_MODE],
    "a refused mode was not followed by the next narrower one",
  );
  assert.deepEqual(await openStages(race.harness), { [FIRST_TICKET_ID]: "working" });
}

async function workerNeverStartsWiderThanTheSetting(): Promise<void> {
  const supported = [WIDEST_MODE];
  const race = await startRace({ maxWorkers: ONE_SLOT, spawnWorker: providerWith(supported) });
  await race.dispatch("a");
  assert.deepEqual(
    modesOf(race.workerSpawns()),
    [AUTOMATIC_MODE, MOST_RESTRICTED_MODE],
    "a refused worker was asked for in a wider mode than the setting",
  );
  const ticket = (await openTickets(race.harness))[FIRST_TICKET_ID];
  assert.equal(ticket?.stage, "failed");
  assert.ok(
    ticket?.summary?.includes(modeRefusal(supported).message),
    "the ticket lost bb's reason",
  );
  assert.ok(
    ticket?.summary?.includes(`"${AUTOMATIC_MODE}"`) && ticket.summary.includes(WORKER_MODE_LABEL),
    "the ticket does not name the ceiling and its setting",
  );
  assert.equal(
    ticket.summary?.includes(PLAIN_FAILURE_PREFIX),
    false,
    "the ticket states the refusal twice",
  );
}

async function outageIsNotTriedInAnotherMode(): Promise<void> {
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    spawnWorker: () => Promise.reject(new Error(OUTAGE)),
  });
  await race.dispatch("a");
  assert.equal(
    race.workerSpawns().length,
    1,
    "a spawn that may have made a thread was asked for again",
  );
  const ticket = (await openTickets(race.harness))[FIRST_TICKET_ID];
  assert.equal(ticket?.stage, "failed");
  assert.ok(ticket?.summary?.includes(OUTAGE), "the ticket lost the cause of the failure");
  assert.ok(
    ticket.summary?.startsWith(PLAIN_FAILURE_PREFIX),
    "the ticket gives bb's error without saying what failed",
  );
  assert.equal(
    ticket.summary?.includes(WORKER_MODE_LABEL),
    false,
    "a failure that no mode can end points the user at the mode setting",
  );
}

async function chatOutageDoesNotNameTheModeSetting(): Promise<void> {
  let orchestratorStatus = TURN_ENDED_STATUS;
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    orchestratorStatus: () => orchestratorStatus,
    respawnOrchestrator: () => Promise.reject(new Error(OUTAGE)),
  });
  orchestratorStatus = GONE_STATUS;
  await assert.rejects(race.harness.callRpc("ensure_orchestrator", null), (cause: unknown) => {
    const { code, message } = cause as { code?: string; message: string };
    assert.equal(code, REFUSAL_CODE, "a chat that bb could not start was reported as a crash");
    assert.ok(message.includes(OUTAGE), "the answer lost the cause of the failure");
    assert.ok(
      !message.includes(CHAT_MODE_LABEL),
      "a failure that no mode can end points the user at the mode setting",
    );
    return true;
  });
  assert.equal(
    race.orchestratorSpawns().length,
    2,
    "a chat spawn that may have made a thread was asked for again",
  );
}

async function chatNarrowsAsWorkersDo(): Promise<void> {
  let orchestratorStatus = TURN_ENDED_STATUS;
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    settings: { orchestratorPermissionMode: WIDEST_MODE },
    orchestratorStatus: () => orchestratorStatus,
    respawnOrchestrator: providerWith([MOST_RESTRICTED_MODE]),
  });
  orchestratorStatus = GONE_STATUS;
  assert.deepEqual(await race.harness.callRpc("ensure_orchestrator", null), {
    threadId: REPLACEMENT_ORCHESTRATOR_ID,
  });
  // The first chat of the host starts in the ceiling; the replacement is refused down to the last mode.
  assert.deepEqual(modesOf(race.orchestratorSpawns()), [
    WIDEST_MODE,
    WIDEST_MODE,
    AUTOMATIC_MODE,
    MOST_RESTRICTED_MODE,
  ]);
}

async function refusedChatAnswersWithTheReason(): Promise<void> {
  let orchestratorStatus = TURN_ENDED_STATUS;
  const supported = [WIDEST_MODE];
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    orchestratorStatus: () => orchestratorStatus,
    respawnOrchestrator: providerWith(supported),
  });
  orchestratorStatus = GONE_STATUS;
  await assert.rejects(race.harness.callRpc("ensure_orchestrator", null), (cause: unknown) => {
    const { code, message } = cause as { code?: string; message: string };
    assert.equal(code, REFUSAL_CODE, "a refused chat was reported as a plugin crash");
    assert.ok(message.includes(modeRefusal(supported).message), "the answer lost bb's reason");
    assert.ok(
      message.includes(`"${MOST_RESTRICTED_MODE}"`) && message.includes(CHAT_MODE_LABEL),
      "the answer does not name the ceiling and its setting",
    );
    assert.equal(
      message.includes(PLAIN_FAILURE_PREFIX),
      false,
      "the answer states the refusal twice",
    );
    return true;
  });
  assert.deepEqual(
    modesOf(race.orchestratorSpawns()),
    [MOST_RESTRICTED_MODE, MOST_RESTRICTED_MODE],
    "a refused chat was asked for in a wider mode than the setting",
  );
}

const STEPS: readonly Step[] = [
  ["threads start in the default modes", threadsStartInTheDefaultModes],
  ["threads start in the modes the settings name", threadsStartInTheModesTheSettingsName],
  ["a value that is no bb mode falls back to the default", unknownModeFallsBackToTheDefault],
  [
    "a provider without the mode gets the next narrower one",
    providerWithoutTheModeGetsNarrowerMode,
  ],
  ["a worker never starts wider than the setting", workerNeverStartsWiderThanTheSetting],
  ["a failure that is no refusal is not tried in another mode", outageIsNotTriedInAnotherMode],
  [
    "a chat failure that is no refusal does not name the mode setting",
    chatOutageDoesNotNameTheModeSetting,
  ],
  ["the chat narrows its mode as a worker does", chatNarrowsAsWorkersDo],
  ["a refused chat answers with bb's reason", refusedChatAnswersWithTheReason],
];

function runModes(): Promise<void> {
  return runSteps("modes", STEPS, disposeRaces);
}

export { runModes };
