/**
 * The worker profile: the provider, model and reasoning effort that the
 * settings name for new workers. Before the settings existed, a worker ran
 * on whatever bb remembered, which on the owner's install was a free model
 * that hit its rate limit (ticket T-18). A new install now starts workers
 * on a shipped profile, and emptied settings hand the choice back to bb.
 * These steps hold the rules that make the settings safe to rely on: the
 * values reach bb as they were stored, a value that cannot be used stops
 * the worker, and a refusal tells the user which settings to look at.
 */

import assert from "node:assert/strict";
import { workerProfileOf } from "../src/worker-profile.ts";
import { disposeRaces, ONE_SLOT, type Race, SPARE_SLOTS, startRace } from "./smoke-race-host.ts";
import { openTickets } from "./smoke-race-queries.ts";
import { FIRST_TICKET_ID, runSteps, type SpawnProfile, type Step } from "./smoke-support.ts";

/** A profile as a user stores it; the ids are made up, because bb decides which exist. */
const PROVIDER = "provider-a";
const MODEL = "model-a-1";
const EFFORT = "medium";
/** The profile as bb's thread start names its fields. */
const PROFILE = { providerId: PROVIDER, model: MODEL, reasoningLevel: EFFORT };
const PROFILE_SETTINGS = {
  workerProvider: PROVIDER,
  workerModel: MODEL,
  workerReasoningEffort: EFFORT,
};
/** The profile settings as a user empties them, to hand the choice back to bb. */
const EMPTIED_SETTINGS = { workerProvider: "", workerModel: "", workerReasoningEffort: "" };
/**
 * The profile a new install starts workers on, written out so a change of
 * the shipped default fails a step: it decides what the work costs.
 */
const SHIPPED_PROFILE = {
  providerId: "claude-code",
  model: "claude-opus-5-5",
  reasoningLevel: "medium",
};
/** The fields a spawn must not carry when the settings name no profile. */
const PROFILE_FIELDS = ["providerId", "model", "reasoningLevel"] as const;
/** A model id of a provider that groups its models, to prove such an id passes unchanged. */
const GROUPED_MODEL = '["group-a","model-b"]';
/** A zero-width space: invisible in bb's settings, and able to split a word in a log line. */
const HIDDEN_CHARACTER = "\u200b";
const MODEL_WITH_HIDDEN_CHARACTER = `model${HIDDEN_CHARACTER}a`;
/** One character more than the plugin sends to bb; written out, so a change of the limit fails a step. */
const TOO_LONG_LENGTH = 201;
const TOO_LONG_VALUE = "m".repeat(TOO_LONG_LENGTH);
/** A line separator that is no control character, so a rule for those alone lets it pass. */
const LINE_SEPARATOR = "\u2028";
const LINE_SEPARATOR_VALUE = `model${LINE_SEPARATOR}a`;
/** A stored value of the wrong type, as a damaged store could hold. */
const NUMBER_VALUE = 7;
/** The setting names as the user reads them in bb; a failure must show them. */
const MODEL_LABEL = "Worker model";
const PROVIDER_LABEL = "Worker provider";
/** How a refusal says that the profile settings may be its cause. */
const PROFILE_HINT = "The worker settings name";
/** The code bb gives a request it refused before it made anything. */
const REQUEST_REFUSED_CODE = "invalid_request";
/** How bb refuses a thread for a model it does not know. */
const UNKNOWN_MODEL = "HTTP 400: Unknown model for provider provider-a.";
/** A failure of bb that is no refusal. */
const OUTAGE = "HTTP 503: bb is restarting";

const refusal = () =>
  Promise.reject(Object.assign(new Error(UNKNOWN_MODEL), { code: REQUEST_REFUSED_CODE }));

/** The profile fields of a spawn, so a step compares only what it is about. */
function profileOf(spawn: SpawnProfile): SpawnProfile {
  const named = PROFILE_FIELDS.filter((field) => field in spawn);
  return Object.fromEntries(named.map((field) => [field, spawn[field]]));
}

/** The profile of the one worker a step started; a step with no worker must not pass as "no profile". */
function onlyWorkerProfile(race: Race): SpawnProfile {
  const spawns = race.workerSpawns();
  assert.equal(spawns.length, 1, `expected one worker, got ${spawns.length}`);
  return profileOf(spawns[0] ?? {});
}

async function workerStartsOnTheShippedProfile(): Promise<void> {
  const race = await startRace({ maxWorkers: ONE_SLOT });
  await race.dispatch("a");
  assert.deepEqual(
    onlyWorkerProfile(race),
    SHIPPED_PROFILE,
    "a new install does not start workers on the shipped profile",
  );
}

async function emptiedProfileLeavesTheChoiceToBb(): Promise<void> {
  const race = await startRace({ maxWorkers: ONE_SLOT, settings: EMPTIED_SETTINGS });
  await race.dispatch("a");
  assert.deepEqual(
    onlyWorkerProfile(race),
    {},
    "a worker named a provider, model or effort that no setting asked for",
  );
}

async function workerStartsOnTheProfileTheSettingsName(): Promise<void> {
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    // Spaces around a value come from a paste; they are not part of an id.
    settings: { ...PROFILE_SETTINGS, workerModel: ` ${GROUPED_MODEL} ` },
  });
  await race.dispatch("a");
  assert.deepEqual(onlyWorkerProfile(race), { ...PROFILE, model: GROUPED_MODEL });
}

async function partialProfileLeavesTheRestToBb(): Promise<void> {
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    settings: { ...EMPTIED_SETTINGS, workerProvider: PROVIDER },
  });
  await race.dispatch("a");
  assert.deepEqual(onlyWorkerProfile(race), { providerId: PROVIDER });
}

async function profileChangeAppliesToTheNextWorker(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS, settings: EMPTIED_SETTINGS });
  await race.dispatch("a");
  await race.harness.setSettings(PROFILE_SETTINGS);
  await race.dispatch("b");
  assert.deepEqual(
    race.workerSpawns().map(profileOf),
    [{}, PROFILE],
    "a profile change did not reach the next worker without a plugin reload",
  );
}

async function unusableValueStopsTheWorker(): Promise<void> {
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    settings: { ...PROFILE_SETTINGS, workerModel: MODEL_WITH_HIDDEN_CHARACTER },
  });
  await race.dispatch("a");
  assert.equal(race.workerSpawns().length, 0, "a value with a hidden character reached bb");
  const ticket = (await openTickets(race.harness))[FIRST_TICKET_ID];
  assert.equal(ticket?.stage, "failed", "a worker started on bb's default, which nobody chose");
  assert.ok(ticket.summary?.includes(MODEL_LABEL), "the ticket does not name the setting");
  assert.equal(
    ticket.summary?.includes(HIDDEN_CHARACTER),
    false,
    "the ticket repeats the value that cannot be trusted",
  );
}

function everyUnusableValueIsRefused(): Promise<void> {
  // bb's own settings store refuses some of these, so the host cannot hand
  // them to the plugin. The reader is checked by itself as well: it is
  // what stands between a damaged store and a spawn.
  const empty = { providerId: "", model: "", reasoningLevel: "" };
  for (const unusable of [TOO_LONG_VALUE, NUMBER_VALUE, "line\nbreak", LINE_SEPARATOR_VALUE, {}]) {
    assert.throws(
      () => workerProfileOf({ ...empty, providerId: unusable }),
      (cause: unknown) => (cause as Error).message.includes(PROVIDER_LABEL),
      `a provider value of ${typeof unusable} was accepted, or its failure does not name the setting`,
    );
  }
  assert.deepEqual(
    workerProfileOf({ providerId: undefined, model: null, reasoningLevel: "  " }),
    {},
    "a setting that holds nothing was not read as not set",
  );
  return Promise.resolve();
}

async function refusalNamesTheProfileSettings(): Promise<void> {
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    settings: PROFILE_SETTINGS,
    spawnWorker: refusal,
  });
  await race.dispatch("a");
  const ticket = (await openTickets(race.harness))[FIRST_TICKET_ID];
  assert.equal(ticket?.stage, "failed");
  assert.ok(ticket.summary?.includes(UNKNOWN_MODEL), "the ticket lost bb's reason");
  assert.ok(
    ticket.summary?.includes(PROFILE_HINT) &&
      ticket.summary.includes(`provider "${PROVIDER}"`) &&
      ticket.summary.includes(`model "${MODEL}"`) &&
      ticket.summary.includes(`reasoning effort "${EFFORT}"`),
    "a refusal that the profile can cause does not name the profile",
  );
}

async function refusalWithNoProfileStaysAsItWas(): Promise<void> {
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    settings: EMPTIED_SETTINGS,
    spawnWorker: refusal,
  });
  await race.dispatch("a");
  const ticket = (await openTickets(race.harness))[FIRST_TICKET_ID];
  assert.equal(ticket?.stage, "failed");
  assert.equal(
    ticket.summary?.includes(PROFILE_HINT),
    false,
    "a refusal points the user at settings that are empty",
  );
}

async function outageDoesNotNameTheProfile(): Promise<void> {
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    settings: PROFILE_SETTINGS,
    spawnWorker: () => Promise.reject(new Error(OUTAGE)),
  });
  await race.dispatch("a");
  const ticket = (await openTickets(race.harness))[FIRST_TICKET_ID];
  assert.equal(ticket?.stage, "failed");
  assert.ok(ticket.summary?.includes(OUTAGE), "the ticket lost the cause of the failure");
  assert.equal(
    ticket.summary?.includes(PROFILE_HINT),
    false,
    "a failure that no setting can end points the user at the profile settings",
  );
}

const STEPS: readonly Step[] = [
  ["a worker starts on the shipped profile", workerStartsOnTheShippedProfile],
  ["an emptied profile leaves the choice to bb", emptiedProfileLeavesTheChoiceToBb],
  ["a worker starts on the profile the settings name", workerStartsOnTheProfileTheSettingsName],
  ["a part of a profile leaves the rest to bb", partialProfileLeavesTheRestToBb],
  ["a profile change applies to the next worker", profileChangeAppliesToTheNextWorker],
  ["a profile value that cannot be used stops the worker", unusableValueStopsTheWorker],
  ["every profile value that cannot be used is refused", everyUnusableValueIsRefused],
  ["a refusal names the profile settings", refusalNamesTheProfileSettings],
  ["a refusal with an emptied profile stays as it was", refusalWithNoProfileStaysAsItWas],
  ["a failure that is no refusal does not name the profile", outageDoesNotNameTheProfile],
];

function runProfile(): Promise<void> {
  return runSteps("profile", STEPS, disposeRaces);
}

export { runProfile };
