/**
 * What a worker thread runs on: its provider, its model, and how hard the
 * model thinks. The three values are one unit on purpose. A model belongs
 * to a provider and an effort to a model, so a choice of one without the
 * others has no meaning, and a later routing step can pick a whole
 * profile for a ticket. Today the settings hold one profile for every
 * worker.
 */

import { reasonOf } from "./bb-errors.ts";
import {
  ORCHESTRATOR_EFFORT_SETTING_LABEL,
  ORCHESTRATOR_MODEL_SETTING_LABEL,
  ORCHESTRATOR_PROVIDER_SETTING_LABEL,
  WORKER_EFFORT_SETTING_LABEL,
  WORKER_MODEL_SETTING_LABEL,
  WORKER_PROFILE_VALUE_MAX_LENGTH,
  WORKER_PROFILE_VALUE_PATTERN,
  WORKER_PROVIDER_SETTING_LABEL,
} from "./constants.ts";
import { SupervisorError } from "./supervisor-error.ts";

/**
 * The fields carry the names of bb's thread start, so a profile goes into
 * a spawn as it is. A field that is absent leaves that choice to bb: the
 * plugin then behaves as it did before the settings existed.
 */
interface WorkerProfile {
  providerId?: string;
  model?: string;
  reasoningLevel?: string;
}

/** The profile values as bb stores them: input from outside the plugin, of any type. */
type StoredProfile = Record<keyof WorkerProfile, unknown>;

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
 * The value one stored profile setting names, or `undefined` for "not
 * set". A value that cannot be used throws: a silent fall back to bb's
 * default would run workers on a model the user did not choose, with a
 * different cost, and nobody would see why. The text does not repeat the
 * value, because the value is what cannot be trusted.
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
      `The plugin setting "${label}" holds a value that cannot be used: it must be text of at most ${WORKER_PROFILE_VALUE_MAX_LENGTH} characters with no hidden character. Correct it, or empty it to use bb's default.`,
    );
  }
  return value;
}

/** Parses a stored profile against its role's setting labels, failing closed on unusable values. */
function profileOf(stored: StoredProfile, fields: readonly ProfileFieldSpec[]): WorkerProfile {
  const profile: WorkerProfile = {};
  for (const [field, label] of fields) {
    const value = profileValueOf(label, stored[field]);
    if (value !== undefined) {
      profile[field] = value;
    }
  }
  return profile;
}

/** The worker profile the stored settings name; throws for a value that cannot be used. */
function workerProfileOf(stored: StoredProfile): WorkerProfile {
  return profileOf(stored, WORKER_PROFILE_FIELDS);
}

/** The orchestrator profile the stored settings name; throws for a value that cannot be used. */
function orchestratorProfileOf(stored: StoredProfile): WorkerProfile {
  return profileOf(stored, ORCHESTRATOR_PROFILE_FIELDS);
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
  orchestratorProfileOf,
  profileForLog,
  type WorkerProfile,
  workerProfileOf,
};
