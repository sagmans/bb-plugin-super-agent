/**
 * Validates worker and orchestrator execution profiles fail-closed so neither
 * role silently inherits a project's default provider and Antigravity ACP
 * providers never dispatch restricted third-party models (`claude-*`, `gpt-*`).
 */

import { reasonOf } from "./bb-errors.ts";
import {
  ANTIGRAVITY_ACP_PROVIDER_PREFIXES,
  DEFAULT_ANTIGRAVITY_GEMINI_MODEL,
  GEMINI_MODEL_ID_PREFIX,
  ORCHESTRATOR_EFFORT_SETTING_LABEL,
  ORCHESTRATOR_MODEL_SETTING_LABEL,
  ORCHESTRATOR_PROVIDER_SETTING_LABEL,
  WORKER_EFFORT_SETTING_LABEL,
  WORKER_MODEL_SETTING_LABEL,
  WORKER_PROFILE_VALUE_MAX_LENGTH,
  WORKER_PROFILE_VALUE_PATTERN,
  WORKER_PROVIDER_SETTING_LABEL,
} from "./settings-constants.ts";
import { SupervisorError } from "./supervisor-error.ts";

/**
 * Validated profile passed directly into bb thread spawns. `providerId` is
 * always required; optional `model` and `reasoningLevel` fall back to that
 * named provider's own defaults.
 */
interface WorkerProfile {
  providerId: string;
  model?: string;
  reasoningLevel?: string;
}

/** The profile values as bb stores them: input from outside the plugin, of any type. */
type StoredProfile = Record<keyof WorkerProfile, unknown>;

/** Optional legacy fallback provider used when an older install stored empty `orchestratorProvider`. */
interface ProfileValidationOptions {
  fallbackProviderId?: unknown;
}

type ProfileFieldSpec = readonly [keyof WorkerProfile, string, string];

/**
 * Each profile field with its setting label and its name in a sentence.
 * The order is the order a failure text lists them in: from the widest
 * choice to the narrowest.
 */
const WORKER_PROFILE_FIELDS: readonly ProfileFieldSpec[] = [
  ["providerId", WORKER_PROVIDER_SETTING_LABEL, "provider"],
  ["model", WORKER_MODEL_SETTING_LABEL, "model"],
  ["reasoningLevel", WORKER_EFFORT_SETTING_LABEL, "reasoning effort"],
];

/** Same profile field validation for the Super Agent orchestrator thread. */
const ORCHESTRATOR_PROFILE_FIELDS: readonly ProfileFieldSpec[] = [
  ["providerId", ORCHESTRATOR_PROVIDER_SETTING_LABEL, "provider"],
  ["model", ORCHESTRATOR_MODEL_SETTING_LABEL, "model"],
  ["reasoningLevel", ORCHESTRATOR_EFFORT_SETTING_LABEL, "reasoning effort"],
];

/**
 * Identifies Antigravity ACP provider ids using case-insensitive exact or
 * delimiter-boundary prefix matching so sibling names like `agyro` stay unaffected.
 */
function isAntigravityAcpProvider(providerId: string): boolean {
  const normalized = providerId.trim().toLowerCase();
  return ANTIGRAVITY_ACP_PROVIDER_PREFIXES.some(
    (prefix) =>
      normalized === prefix ||
      normalized.startsWith(`${prefix}-`) ||
      normalized.startsWith(`${prefix}_`),
  );
}

/**
 * Returns true when an Antigravity ACP provider explicitly names a non-Gemini
 * model (`claude-*`, `gpt-*`, etc.), which Google ACP docs restrict to allowlisted IDEs.
 */
function isThirdPartyAntigravityModel(providerId: string, model: string | undefined): boolean {
  if (model === undefined || !isAntigravityAcpProvider(providerId)) {
    return false;
  }
  const normalizedModel = model.trim().toLowerCase();
  return normalizedModel !== "" && !normalizedModel.startsWith(GEMINI_MODEL_ID_PREFIX);
}

/**
 * Fails closed when a role omits an explicit provider or pairs an Antigravity
 * ACP provider with a non-Gemini third-party model.
 */
function assertAllowedProfile(
  providerId: string | undefined,
  model: string | undefined,
  providerLabel: string,
  modelLabel: string,
): asserts providerId is string {
  if (providerId === undefined || providerId.trim() === "") {
    throw new SupervisorError(
      `The plugin setting "${providerLabel}" is empty. Set "${providerLabel}" in Super Agent plugin settings so automated threads never inherit a project's default provider.`,
    );
  }
  if (isThirdPartyAntigravityModel(providerId, model)) {
    throw new SupervisorError(
      `The plugin setting "${modelLabel}" names non-Gemini model "${model}" on Antigravity ACP provider "${providerId}". Only Gemini models (such as gemini-4-neon) are allowed on Antigravity in bb; choose a Gemini model or clear "${modelLabel}".`,
    );
  }
}

/**
 * The value one stored profile setting names, or `undefined` for "not
 * set". A value that cannot be used throws: a silent fall back would run
 * threads on a model the user did not choose, and nobody would see why.
 * The text does not repeat the value, because the value cannot be trusted.
 */
function profileValueOf(label: string, stored: unknown): string | undefined {
  // Settings saved before these keys existed hold no value for them.
  if (stored === undefined || stored === null) {
    return undefined;
  }
  const value = typeof stored === "string" ? stored.trim() : stored;
  if (value === "") {
    return undefined;
  }
  if (
    typeof value !== "string" ||
    value.length > WORKER_PROFILE_VALUE_MAX_LENGTH ||
    !WORKER_PROFILE_VALUE_PATTERN.test(value)
  ) {
    throw new SupervisorError(
      `The plugin setting "${label}" holds a value that cannot be used: it must be text of at most ${WORKER_PROFILE_VALUE_MAX_LENGTH} characters with no hidden character. Correct it in Super Agent plugin settings.`,
    );
  }
  return value;
}

/** Parses stored profile fields against their setting labels before policy enforcement. */
function partialProfileOf(
  stored: StoredProfile,
  fields: readonly ProfileFieldSpec[],
): Partial<WorkerProfile> {
  const profile: Partial<WorkerProfile> = {};
  for (const [field, label] of fields) {
    const value = profileValueOf(label, stored[field]);
    if (value !== undefined) {
      profile[field] = value;
    }
  }
  return profile;
}

/** Pins an explicit Gemini model when an Antigravity ACP profile omits one so third-party CLI defaults cannot run. */
function finalizeAllowedProfile(
  parsed: Partial<WorkerProfile>,
  providerId: string | undefined,
  providerLabel: string,
  modelLabel: string,
): WorkerProfile {
  assertAllowedProfile(providerId, parsed.model, providerLabel, modelLabel);
  if (parsed.model === undefined && isAntigravityAcpProvider(providerId)) {
    return { ...parsed, providerId, model: DEFAULT_ANTIGRAVITY_GEMINI_MODEL };
  }
  return { ...parsed, providerId };
}

/** The worker profile the stored settings name; fails closed when missing or invalid. */
function workerProfileOf(stored: StoredProfile): WorkerProfile {
  const parsed = partialProfileOf(stored, WORKER_PROFILE_FIELDS);
  return finalizeAllowedProfile(
    parsed,
    parsed.providerId,
    WORKER_PROVIDER_SETTING_LABEL,
    WORKER_MODEL_SETTING_LABEL,
  );
}

/**
 * The orchestrator profile the stored settings name. Legacy installs with an
 * empty `orchestratorProvider` fall back to `workerProvider` before failing
 * closed so hidden router sessions never inherit a personal project's default.
 */
function orchestratorProfileOf(
  stored: StoredProfile,
  options: ProfileValidationOptions = {},
): WorkerProfile {
  const parsed = partialProfileOf(stored, ORCHESTRATOR_PROFILE_FIELDS);
  const providerId =
    parsed.providerId ?? profileValueOf(WORKER_PROVIDER_SETTING_LABEL, options.fallbackProviderId);
  return finalizeAllowedProfile(
    parsed,
    providerId,
    ORCHESTRATOR_PROVIDER_SETTING_LABEL,
    ORCHESTRATOR_MODEL_SETTING_LABEL,
  );
}

/** The set values of a profile in a sentence, such as `provider "a", model "b"`. */
function describeProfile(profile: WorkerProfile): string {
  return WORKER_PROFILE_FIELDS.filter(([field]) => profile[field] !== undefined)
    .map(([field, , name]) => `${name} ${JSON.stringify(profile[field])}`)
    .join(", ");
}

/**
 * A profile for a log line. The settings handler logs each change, and a
 * value that cannot be used must show there, not stop the handler.
 */
function profileForLog(read: () => WorkerProfile): WorkerProfile | { unusable: string } {
  try {
    return read();
  } catch (cause) {
    return { unusable: reasonOf(cause) };
  }
}

export {
  describeProfile,
  isThirdPartyAntigravityModel,
  orchestratorProfileOf,
  profileForLog,
  type WorkerProfile,
  workerProfileOf,
};
