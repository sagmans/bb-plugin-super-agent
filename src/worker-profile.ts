/**
 * Validates worker and orchestrator execution profiles fail-closed so neither
 * automated role silently inherits a project's interactive default provider or
 * dispatches onto consumer-OAuth ACP providers unless explicitly opted in.
 */

import { reasonOf } from "./bb-errors.ts";
import {
  ALLOW_RESTRICTED_PROVIDERS_SETTING_LABEL,
  ORCHESTRATOR_EFFORT_SETTING_LABEL,
  ORCHESTRATOR_MODEL_SETTING_LABEL,
  ORCHESTRATOR_PROVIDER_SETTING_LABEL,
  RESTRICTED_AUTOMATION_PROVIDER_PREFIXES,
  WORKER_EFFORT_SETTING_LABEL,
  WORKER_MODEL_SETTING_LABEL,
  WORKER_PROFILE_VALUE_MAX_LENGTH,
  WORKER_PROFILE_VALUE_PATTERN,
  WORKER_PROVIDER_SETTING_LABEL,
} from "./constants.ts";
import { SupervisorError } from "./supervisor-error.ts";

/**
 * Validated profile passed directly into bb thread spawns. `providerId` is
 * always required and allowed; optional `model` and `reasoningLevel` fall back
 * to that named provider's own defaults.
 */
interface WorkerProfile {
  providerId: string;
  model?: string;
  reasoningLevel?: string;
}

/** The profile values as bb stores them: input from outside the plugin, of any type. */
type StoredProfile = Record<keyof WorkerProfile, unknown>;

/** Optional policy flags controlling legacy fallback and restricted provider opt-in. */
interface ProfileValidationOptions {
  allowRestricted?: boolean;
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
 * Identifies consumer-OAuth ACP providers blocked by default for automated
 * orchestration using case-insensitive exact or delimiter-boundary prefix matching.
 */
function isRestrictedAutomationProvider(providerId: string): boolean {
  const normalized = providerId.trim().toLowerCase();
  return RESTRICTED_AUTOMATION_PROVIDER_PREFIXES.some(
    (prefix) =>
      normalized === prefix ||
      normalized.startsWith(`${prefix}-`) ||
      normalized.startsWith(`${prefix}_`),
  );
}

/**
 * Fails closed when an automated role omits an explicit provider or names a
 * consumer-OAuth ACP provider without explicit opt-in.
 */
function assertAllowedProvider(
  providerId: string | undefined,
  roleLabel: string,
  allowRestricted: boolean,
): asserts providerId is string {
  if (providerId === undefined || providerId.trim() === "") {
    throw new SupervisorError(
      `The plugin setting "${roleLabel}" is empty. Set "${roleLabel}" in Super Agent plugin settings so automated threads never inherit a project's interactive default provider.`,
    );
  }
  if (!allowRestricted && isRestrictedAutomationProvider(providerId)) {
    throw new SupervisorError(
      `The plugin setting "${roleLabel}" names restricted consumer-OAuth ACP provider "${providerId}". Choose another provider, or explicitly enable "${ALLOW_RESTRICTED_PROVIDERS_SETTING_LABEL}" in Super Agent plugin settings.`,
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

/** Parses stored profile fields against their setting labels before provider enforcement. */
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

/** The worker profile the stored settings name; fails closed when missing or restricted. */
function workerProfileOf(
  stored: StoredProfile,
  options: Pick<ProfileValidationOptions, "allowRestricted"> = {},
): WorkerProfile {
  const parsed = partialProfileOf(stored, WORKER_PROFILE_FIELDS);
  assertAllowedProvider(
    parsed.providerId,
    WORKER_PROVIDER_SETTING_LABEL,
    options.allowRestricted === true,
  );
  return { ...parsed, providerId: parsed.providerId };
}

/**
 * The orchestrator profile the stored settings name. Legacy installs with an
 * empty `orchestratorProvider` fall back to `workerProvider` before failing
 * closed so hidden router sessions never inherit `proj_personal`'s default.
 */
function orchestratorProfileOf(
  stored: StoredProfile,
  options: ProfileValidationOptions = {},
): WorkerProfile {
  const parsed = partialProfileOf(stored, ORCHESTRATOR_PROFILE_FIELDS);
  let sourceLabel: string = ORCHESTRATOR_PROVIDER_SETTING_LABEL;
  if (parsed.providerId === undefined) {
    const fallback = profileValueOf(WORKER_PROVIDER_SETTING_LABEL, options.fallbackProviderId);
    if (fallback !== undefined) {
      parsed.providerId = fallback;
      sourceLabel = WORKER_PROVIDER_SETTING_LABEL;
    }
  }
  assertAllowedProvider(parsed.providerId, sourceLabel, options.allowRestricted === true);
  return { ...parsed, providerId: parsed.providerId };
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
  isRestrictedAutomationProvider,
  orchestratorProfileOf,
  profileForLog,
  type WorkerProfile,
  workerProfileOf,
};
