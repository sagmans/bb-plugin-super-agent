/**
 * Pure role-profile state helpers and default specs shared by the Super Agent
 * settings section and card components so UI files export only components.
 */

import {
  ALLOW_RESTRICTED_PROVIDERS_SETTING_LABEL,
  DEFAULT_ORCHESTRATOR_PERMISSION_MODE,
  DEFAULT_ORCHESTRATOR_PROVIDER,
  DEFAULT_WORKER_EFFORT,
  DEFAULT_WORKER_MODEL,
  DEFAULT_WORKER_PERMISSION_MODE,
  DEFAULT_WORKER_PROVIDER,
  PERMISSION_MODES,
} from "../src/constants.ts";
import type { PermissionMode } from "../src/permission-modes.ts";
import { isRestrictedAutomationProvider } from "../src/worker-profile.ts";

interface ProfileKeySpec {
  provider: string;
  model: string;
  effort: string;
  mode: string;
}

interface RoleDefaults {
  provider: string;
  model: string;
  effort: string;
  mode: PermissionMode;
}

interface ResolvedRoleProfile {
  providerId: string;
  model: string;
  reasoningLevel: string;
  permissionMode: PermissionMode;
  activeProvider: string;
  isDefault: boolean;
  savedRestricted: boolean;
}

const WORKER_KEYS: ProfileKeySpec = {
  provider: "workerProvider",
  model: "workerModel",
  effort: "workerReasoningEffort",
  mode: "workerPermissionMode",
};

const ORCHESTRATOR_KEYS: ProfileKeySpec = {
  provider: "orchestratorProvider",
  model: "orchestratorModel",
  effort: "orchestratorReasoningEffort",
  mode: "orchestratorPermissionMode",
};

const WORKER_DEFAULTS: RoleDefaults = {
  provider: DEFAULT_WORKER_PROVIDER,
  model: DEFAULT_WORKER_MODEL,
  effort: DEFAULT_WORKER_EFFORT,
  mode: DEFAULT_WORKER_PERMISSION_MODE,
};

const ORCHESTRATOR_DEFAULTS: RoleDefaults = {
  provider: DEFAULT_ORCHESTRATOR_PROVIDER,
  model: "",
  effort: "",
  mode: DEFAULT_ORCHESTRATOR_PERMISSION_MODE,
};

function stringSetting(values: Record<string, unknown>, key: string, fallback = ""): string {
  const value = values[key];
  return typeof value === "string" ? value.trim() : fallback;
}

function modeSetting(
  values: Record<string, unknown>,
  key: string,
  fallback: PermissionMode,
): PermissionMode {
  const value = values[key];
  return PERMISSION_MODES.find((mode) => mode === value) ?? fallback;
}

/** Formats the blocked-provider guidance naming the opt-in setting explicitly. */
function restrictedSelectionMessage(providerId: string): string {
  return `Provider "${providerId}" is a consumer-OAuth ACP provider blocked for automated orchestration. Pick another provider or enable "${ALLOW_RESTRICTED_PROVIDERS_SETTING_LABEL}" first.`;
}

/** Computes one role card's resolved profile values, default status, and restriction alert state. */
function resolveRoleProfile(args: {
  keys: ProfileKeySpec;
  values: Record<string, unknown>;
  defaults: RoleDefaults;
  fallbackProviderId: string;
  allowRestricted: boolean;
}): ResolvedRoleProfile {
  const providerId = stringSetting(args.values, args.keys.provider, args.defaults.provider);
  const model = stringSetting(args.values, args.keys.model, args.defaults.model);
  const reasoningLevel = stringSetting(args.values, args.keys.effort, args.defaults.effort);
  const permissionMode = modeSetting(args.values, args.keys.mode, args.defaults.mode);
  const isDefault =
    providerId === args.defaults.provider &&
    model === args.defaults.model &&
    reasoningLevel === args.defaults.effort;
  const activeProvider = providerId === "" ? args.fallbackProviderId : providerId;
  const savedRestricted =
    !args.allowRestricted && providerId !== "" && isRestrictedAutomationProvider(providerId);
  return {
    providerId,
    model,
    reasoningLevel,
    permissionMode,
    activeProvider,
    isDefault,
    savedRestricted,
  };
}

export {
  ORCHESTRATOR_DEFAULTS,
  ORCHESTRATOR_KEYS,
  type ProfileKeySpec,
  type ResolvedRoleProfile,
  type RoleDefaults,
  resolveRoleProfile,
  restrictedSelectionMessage,
  WORKER_DEFAULTS,
  WORKER_KEYS,
};
