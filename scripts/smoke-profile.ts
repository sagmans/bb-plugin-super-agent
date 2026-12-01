/**
 * Worker and orchestrator profile guardrails: every spawned thread names an
 * explicit provider (never inheriting a project's default) and Antigravity ACP
 * providers accept Gemini models while rejecting restricted third-party models.
 */

import assert from "node:assert/strict";
import {
  isAntigravityAcpProvider,
  isThirdPartyAntigravityModel,
  orchestratorProfileOf,
  workerProfileOf,
} from "../src/worker-profile.ts";
import { disposeRaces, ONE_SLOT, type Race, SPARE_SLOTS, startRace } from "./smoke-race-host.ts";
import { openTickets } from "./smoke-race-queries.ts";
import { FIRST_TICKET_ID, runSteps, type SpawnProfile, type Step } from "./smoke-support.ts";

const PROVIDER = "provider-a";
const INITIAL_PROVIDER = "provider-initial";
const MODEL = "model-a-1";
const EFFORT = "medium";
const PROFILE = { providerId: PROVIDER, model: MODEL, reasoningLevel: EFFORT };
const PROFILE_SETTINGS = {
  workerProvider: PROVIDER,
  workerModel: MODEL,
  workerReasoningEffort: EFFORT,
};
const EMPTIED_SETTINGS = { workerProvider: "", workerModel: "", workerReasoningEffort: "" };
const SHIPPED_PROFILE = {
  providerId: "claude-code",
  model: "claude-opus-5-5",
  reasoningLevel: "medium",
};
const PROFILE_FIELDS = ["providerId", "model", "reasoningLevel"] as const;
const ANTIGRAVITY_PROVIDERS = [
  "agy",
  "antigravity",
  "acp-agy",
  "acp-agy-acp",
  "acp-antigravity-acp",
  " AGY ",
] as const;
const NON_ANTIGRAVITY_SIBLING = "agyro";
const GEMINI_NEON_MODEL = "gemini-4-neon";
const XHIGH_EFFORT = "xhigh";
const THIRD_PARTY_GPT_MODEL = "gpt-oss-120b-medium";
const ORCHESTRATOR_MODEL_LABEL = "Super Agent model";
const GROUPED_MODEL = '["group-a","model-b"]';
const HIDDEN_CHARACTER = "\u200b";
const MODEL_WITH_HIDDEN_CHARACTER = `model${HIDDEN_CHARACTER}a`;
const TOO_LONG_LENGTH = 201;
const TOO_LONG_VALUE = "m".repeat(TOO_LONG_LENGTH);
const LINE_SEPARATOR = "\u2028";
const LINE_SEPARATOR_VALUE = `model${LINE_SEPARATOR}a`;
const NUMBER_VALUE = 7;
const MODEL_LABEL = "Worker model";
const PROVIDER_LABEL = "Worker provider";
const ORCHESTRATOR_PROVIDER_LABEL = "Super Agent provider";
const PROFILE_HINT = "The worker settings name";
const REQUEST_REFUSED_CODE = "invalid_request";
const UNKNOWN_MODEL = "HTTP 400: Unknown model for provider provider-a.";
const OUTAGE = "HTTP 503: bb is restarting";

const refusal = () =>
  Promise.reject(Object.assign(new Error(UNKNOWN_MODEL), { code: REQUEST_REFUSED_CODE }));

function profileOf(spawn: SpawnProfile): SpawnProfile {
  const named = PROFILE_FIELDS.filter((field) => field in spawn);
  return Object.fromEntries(named.map((field) => [field, spawn[field]]));
}

function onlyWorkerProfile(race: Race): SpawnProfile {
  const spawns = race.workerSpawns();
  assert.equal(spawns.length, 1, `expected one worker, got ${spawns.length}`);
  return profileOf(spawns[0] ?? {});
}

async function assertFirstTicketFailed(race: Race, snippet: string): Promise<string> {
  const ticket = (await openTickets(race.harness))[FIRST_TICKET_ID];
  assert.equal(ticket?.stage, "failed");
  const summary = ticket.summary ?? "";
  assert.ok(summary.includes(snippet), `expected "${snippet}" in "${summary}"`);
  return summary;
}

async function workerStartsOnTheShippedProfile(): Promise<void> {
  const race = await startRace({ maxWorkers: ONE_SLOT });
  await race.dispatch("a");
  assert.deepEqual(onlyWorkerProfile(race), SHIPPED_PROFILE);
  assert.equal(race.orchestratorSpawns()[0]?.providerId, SHIPPED_PROFILE.providerId);
}

async function emptiedWorkerProviderFailsClosed(): Promise<void> {
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    settings: { ...EMPTIED_SETTINGS, orchestratorProvider: PROVIDER },
  });
  await race.dispatch("a");
  assert.equal(race.workerSpawns().length, 0);
  await assertFirstTicketFailed(race, PROVIDER_LABEL);
}

async function orchestratorFallsBackToWorkerAndFailsClosedWhenBothEmpty(): Promise<void> {
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    settings: { ...PROFILE_SETTINGS, orchestratorProvider: "" },
  });
  assert.equal(race.orchestratorSpawns()[0]?.providerId, PROVIDER);
  await assert.rejects(
    () =>
      startRace({
        maxWorkers: ONE_SLOT,
        settings: { ...EMPTIED_SETTINGS, orchestratorProvider: "" },
      }),
    (cause: unknown) =>
      cause instanceof Error && cause.message.includes(ORCHESTRATOR_PROVIDER_LABEL),
  );
  // Legacy empty orchestrator falling back to an Antigravity worker still rejects a non-Gemini router model.
  assert.throws(
    () =>
      orchestratorProfileOf(
        { providerId: "", model: SHIPPED_PROFILE.model, reasoningLevel: "" },
        { fallbackProviderId: "agy" },
      ),
    (cause: unknown) => cause instanceof Error && cause.message.includes(ORCHESTRATOR_MODEL_LABEL),
  );
}

async function verifyAntigravityProviderRules(rawProvider: string): Promise<void> {
  const provider = rawProvider.trim();
  const allowed = await startRace({
    maxWorkers: ONE_SLOT,
    settings: {
      orchestratorProvider: rawProvider,
      orchestratorModel: GEMINI_NEON_MODEL,
      orchestratorReasoningEffort: XHIGH_EFFORT,
      workerProvider: rawProvider,
      workerModel: "",
      workerReasoningEffort: "",
    },
  });
  await allowed.dispatch("a");
  assert.equal(allowed.orchestratorSpawns()[0]?.providerId, provider);
  assert.deepEqual(onlyWorkerProfile(allowed), { providerId: provider });

  const blockedWorker = await startRace({
    maxWorkers: ONE_SLOT,
    settings: {
      orchestratorProvider: PROVIDER,
      workerProvider: rawProvider,
      workerModel: SHIPPED_PROFILE.model,
      workerReasoningEffort: "",
    },
  });
  await blockedWorker.dispatch("a");
  assert.equal(blockedWorker.workerSpawns().length, 0);
  await assertFirstTicketFailed(blockedWorker, MODEL_LABEL);

  await assert.rejects(
    () =>
      startRace({
        maxWorkers: ONE_SLOT,
        settings: {
          orchestratorProvider: rawProvider,
          orchestratorModel: THIRD_PARTY_GPT_MODEL,
        },
      }),
    (cause: unknown) => cause instanceof Error && cause.message.includes(ORCHESTRATOR_MODEL_LABEL),
  );
}

async function antigravityAllowsGeminiAndBlocksThirdPartyModels(): Promise<void> {
  assert.equal(isAntigravityAcpProvider(NON_ANTIGRAVITY_SIBLING), false);
  assert.equal(isThirdPartyAntigravityModel(NON_ANTIGRAVITY_SIBLING, SHIPPED_PROFILE.model), false);
  assert.equal(isThirdPartyAntigravityModel("agy", GEMINI_NEON_MODEL), false);
  assert.equal(isThirdPartyAntigravityModel("agy", SHIPPED_PROFILE.model), true);
  await Promise.all(ANTIGRAVITY_PROVIDERS.map(verifyAntigravityProviderRules));
}

async function workerStartsOnTheProfileTheSettingsName(): Promise<void> {
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    settings: { ...PROFILE_SETTINGS, workerModel: ` ${GROUPED_MODEL} ` },
  });
  await race.dispatch("a");
  assert.deepEqual(onlyWorkerProfile(race), { ...PROFILE, model: GROUPED_MODEL });
}

async function partialProfileUsesProviderDefaults(): Promise<void> {
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    settings: { ...EMPTIED_SETTINGS, workerProvider: PROVIDER },
  });
  await race.dispatch("a");
  assert.deepEqual(onlyWorkerProfile(race), { providerId: PROVIDER });
}

async function profileChangeAppliesToTheNextWorker(): Promise<void> {
  const race = await startRace({
    maxWorkers: SPARE_SLOTS,
    settings: { ...EMPTIED_SETTINGS, workerProvider: INITIAL_PROVIDER },
  });
  await race.dispatch("a");
  await race.harness.setSettings(PROFILE_SETTINGS);
  await race.dispatch("b");
  assert.deepEqual(race.workerSpawns().map(profileOf), [{ providerId: INITIAL_PROVIDER }, PROFILE]);
}

async function unusableValueStopsTheWorker(): Promise<void> {
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    settings: { ...PROFILE_SETTINGS, workerModel: MODEL_WITH_HIDDEN_CHARACTER },
  });
  await race.dispatch("a");
  assert.equal(race.workerSpawns().length, 0);
  const summary = await assertFirstTicketFailed(race, MODEL_LABEL);
  assert.equal(summary.includes(HIDDEN_CHARACTER), false);
}

function everyUnusableValueIsRefused(): Promise<void> {
  const empty = { providerId: "", model: "", reasoningLevel: "" };
  for (const unusable of [TOO_LONG_VALUE, NUMBER_VALUE, "line\nbreak", LINE_SEPARATOR_VALUE, {}]) {
    assert.throws(
      () => workerProfileOf({ ...empty, providerId: unusable }),
      (cause: unknown) => (cause as Error).message.includes(PROVIDER_LABEL),
    );
  }
  assert.throws(
    () => workerProfileOf({ providerId: undefined, model: null, reasoningLevel: "  " }),
    (cause: unknown) => (cause as Error).message.includes(PROVIDER_LABEL),
  );
  assert.throws(
    () => orchestratorProfileOf({ providerId: "", model: "", reasoningLevel: "" }),
    (cause: unknown) => (cause as Error).message.includes(ORCHESTRATOR_PROVIDER_LABEL),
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
  const summary = await assertFirstTicketFailed(race, UNKNOWN_MODEL);
  assert.ok(
    summary.includes(PROFILE_HINT) &&
      summary.includes(`provider "${PROVIDER}"`) &&
      summary.includes(`model "${MODEL}"`) &&
      summary.includes(`reasoning effort "${EFFORT}"`),
  );
}

async function outageDoesNotNameTheProfile(): Promise<void> {
  const race = await startRace({
    maxWorkers: ONE_SLOT,
    settings: PROFILE_SETTINGS,
    spawnWorker: () => Promise.reject(new Error(OUTAGE)),
  });
  await race.dispatch("a");
  const summary = await assertFirstTicketFailed(race, OUTAGE);
  assert.equal(summary.includes(PROFILE_HINT), false);
}

const STEPS: readonly Step[] = [
  ["a worker and orchestrator start on the shipped defaults", workerStartsOnTheShippedProfile],
  ["an emptied worker provider fails closed", emptiedWorkerProviderFailsClosed],
  [
    "an empty orchestrator provider falls back to workerProvider and fails closed when both are empty",
    orchestratorFallsBackToWorkerAndFailsClosedWhenBothEmpty,
  ],
  [
    "Antigravity ACP providers accept Gemini models and fail closed on third-party models",
    antigravityAllowsGeminiAndBlocksThirdPartyModels,
  ],
  ["a worker starts on the profile the settings name", workerStartsOnTheProfileTheSettingsName],
  [
    "a provider-only profile leaves model and effort to that provider",
    partialProfileUsesProviderDefaults,
  ],
  ["a profile change applies to the next worker", profileChangeAppliesToTheNextWorker],
  ["a profile value that cannot be used stops the worker", unusableValueStopsTheWorker],
  ["every profile value that cannot be used is refused", everyUnusableValueIsRefused],
  ["a refusal names the profile settings", refusalNamesTheProfileSettings],
  ["a failure that is no refusal does not name the profile", outageDoesNotNameTheProfile],
];

function runProfile(): Promise<void> {
  return runSteps("profile", STEPS, disposeRaces);
}

export { runProfile };
