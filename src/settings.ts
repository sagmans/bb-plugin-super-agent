/**
 * The plugin's settings and how their raw values become safe ones. A
 * setting is input from outside the plugin: bb stores what the user or a
 * CLI call wrote, so every reader takes its value through a function here
 * and never trusts the stored one.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  ALLOW_RESTRICTED_PROVIDERS_SETTING_LABEL,
  CONTEXT_POLICIES,
  DEFAULT_CONTEXT_POLICY,
  DEFAULT_CONTEXT_RESET_PERCENT,
  DEFAULT_MAX_WORKERS,
  DEFAULT_NOTICE_MODE,
  DEFAULT_ORCHESTRATOR_PERMISSION_MODE,
  DEFAULT_ORCHESTRATOR_PROVIDER,
  DEFAULT_PROJECT_ROOT_DIRNAME,
  DEFAULT_WORKER_EFFORT,
  DEFAULT_WORKER_MODEL,
  DEFAULT_WORKER_PERMISSION_MODE,
  DEFAULT_WORKER_PROVIDER,
  MAX_CONTEXT_RESET_PERCENT,
  MAX_MAX_WORKERS,
  MIN_CONTEXT_RESET_PERCENT,
  MIN_MAX_WORKERS,
  NOTICE_MODES,
  ORCHESTRATOR_EFFORT_SETTING_LABEL,
  ORCHESTRATOR_MODE_SETTING_LABEL,
  ORCHESTRATOR_MODEL_SETTING_LABEL,
  ORCHESTRATOR_PROVIDER_SETTING_LABEL,
  PERMISSION_MODES,
  WORKER_EFFORT_SETTING_LABEL,
  WORKER_MODE_SETTING_LABEL,
  WORKER_MODEL_SETTING_LABEL,
  WORKER_PROVIDER_SETTING_LABEL,
} from "./constants.ts";
import type { NoticeMode } from "./notice-outbox.ts";
import type { ContextPolicy } from "./orchestrator-context.ts";
import type { PermissionMode } from "./permission-modes.ts";
import { orchestratorProfileOf, workerProfileOf } from "./worker-profile.ts";

/**
 * What a new worker runs on; the three values form one profile, see
 * `worker-profile.ts`. They are text, not a list of options: bb's
 * providers, their models and their efforts differ on each install and
 * change with each provider release. `workerProvider` must always name an
 * explicit allowed provider; clearing model or effort uses that provider's
 * defaults. Kept out of `defineSettings`, so that function stays readable.
 */
const WORKER_PROFILE_SETTINGS = {
  workerProvider: {
    type: "string",
    label: WORKER_PROVIDER_SETTING_LABEL,
    description:
      "Explicit bb provider id that new worker threads run on, as `bb provider list` shows it. Required so automated workers never silently inherit a project's interactive default.",
    default: DEFAULT_WORKER_PROVIDER,
  },
  workerModel: {
    type: "string",
    label: WORKER_MODEL_SETTING_LABEL,
    description: `Model id that new worker threads run on, as \`bb provider models\` shows it for the provider. Set "${WORKER_PROVIDER_SETTING_LABEL}" too: a model belongs to one provider. Empty uses the provider's default model.`,
    default: DEFAULT_WORKER_MODEL,
  },
  workerReasoningEffort: {
    type: "string",
    label: WORKER_EFFORT_SETTING_LABEL,
    description:
      "Reasoning effort of new worker threads, such as low, medium or high; the model decides which values exist. Empty uses the provider's default.",
    default: DEFAULT_WORKER_EFFORT,
  },
} as const;

/**
 * Provider/model/effort for the Super Agent chat itself. Defaults to an
 * explicit allowed provider so hidden router chats never inherit a personal
 * project's consumer-OAuth provider.
 */
const ORCHESTRATOR_PROFILE_SETTINGS = {
  orchestratorProvider: {
    type: "string",
    label: ORCHESTRATOR_PROVIDER_SETTING_LABEL,
    description: `Explicit bb provider id for a new Super Agent chat. If cleared on an older install, falls back to "${WORKER_PROVIDER_SETTING_LABEL}" instead of bb's project default.`,
    default: DEFAULT_ORCHESTRATOR_PROVIDER,
  },
  orchestratorModel: {
    type: "string",
    label: ORCHESTRATOR_MODEL_SETTING_LABEL,
    description: `Model id for a new Super Agent chat. Set "${ORCHESTRATOR_PROVIDER_SETTING_LABEL}" too. Empty uses the provider's default model.`,
    default: "",
  },
  orchestratorReasoningEffort: {
    type: "string",
    label: ORCHESTRATOR_EFFORT_SETTING_LABEL,
    description: "Reasoning effort for a new Super Agent chat. Empty uses the provider's default.",
    default: "",
  },
  allowRestrictedProviders: {
    type: "boolean",
    label: ALLOW_RESTRICTED_PROVIDERS_SETTING_LABEL,
    description:
      "Off by default: blocks automated Super Agent and worker threads from dispatching to consumer-OAuth ACP providers (such as `agy`, `antigravity`, `acp-agy-*`, or `acp-antigravity-*`). Enable only if you accept that risk or authenticate via API/Enterprise keys.",
    default: false,
  },
} as const;

/** Stateless router settings that control notice delivery and idle context hygiene. */
const ROUTER_SCALE_SETTINGS = {
  orchestratorNoticeMode: {
    type: "select" as const,
    label: "Chat notice delivery",
    description:
      "How worker completions reach the Super Agent chat: batched coalesces bursts into one digest; inbox-only reports solely in the Triage Inbox panel with zero router turns; immediate sends every update individually.",
    options: [...NOTICE_MODES],
    default: DEFAULT_NOTICE_MODE,
  },
  orchestratorContextPolicy: {
    type: "select" as const,
    label: "Idle chat context hygiene",
    description:
      "Action taken automatically when the Super Agent chat is idle above the context threshold: compact summarizes history, clear resets the window (the live ticket index preserves routing state), off disables automatic resets.",
    options: [...CONTEXT_POLICIES],
    default: DEFAULT_CONTEXT_POLICY,
  },
  orchestratorContextResetPercent: {
    type: "number" as const,
    label: "Context hygiene threshold (%)",
    description: `Trigger automatic context hygiene when the idle Super Agent chat reaches this share of its compaction budget (${MIN_CONTEXT_RESET_PERCENT}–${MAX_CONTEXT_RESET_PERCENT}%).`,
    default: DEFAULT_CONTEXT_RESET_PERCENT,
  },
};

/** Kept apart from the plugin entry, so that file stays a readable wiring list. */
function defineSettings(bb: BbPluginApi) {
  return bb.settings.define({
    maxConcurrentWorkers: {
      type: "number",
      label: "Concurrent workers",
      description: `How many worker threads may run a turn at once (${MIN_MAX_WORKERS}–${MAX_MAX_WORKERS}). Extra tickets wait in a queue.`,
      default: DEFAULT_MAX_WORKERS,
    },
    workerPermissionMode: {
      type: "select",
      label: WORKER_MODE_SETTING_LABEL,
      description:
        "The most access a new worker thread may start with. A provider that lacks this bb permission mode gets the next narrower one it supports, never a wider one. With none, the ticket fails with bb's reason.",
      options: [...PERMISSION_MODES],
      default: DEFAULT_WORKER_PERMISSION_MODE,
    },
    ...WORKER_PROFILE_SETTINGS,
    orchestratorPermissionMode: {
      type: "select",
      label: ORCHESTRATOR_MODE_SETTING_LABEL,
      description:
        "The most access a new Super Agent chat may start with, by the same rule as for workers. It does not change a chat that already exists; change that one in its own thread.",
      options: [...PERMISSION_MODES],
      default: DEFAULT_ORCHESTRATOR_PERMISSION_MODE,
    },
    ...ORCHESTRATOR_PROFILE_SETTINGS,
    ...ROUTER_SCALE_SETTINGS,
    newProjectRoot: {
      type: "string",
      label: "Folder for new projects",
      description: `Absolute path that holds projects the Super Agent creates. Empty means ~/${DEFAULT_PROJECT_ROOT_DIRNAME}.`,
      default: "",
    },
    newProjectHostId: {
      type: "string",
      label: "Host for new projects",
      description:
        "bb host id to register new projects on. It must be the bb server's own machine. Empty means bb finds the server's machine itself.",
      default: "",
    },
    linearTracking: {
      type: "boolean",
      label: "Track tickets in Linear",
      description:
        "Super Agent checks Linear before dispatching actionable work, attaches existing or newly created issue(s), uses Linear IDs as primary ticket keys, and binds worker threads automatically; workers own all Linear status transitions and comments. Off: no Linear rules, no issue creation, and no issue recording.",
      default: false,
    },
  });
}

/** The settings as bb stores them: values that the user or a CLI call wrote. */
type StoredSettings = Awaited<ReturnType<ReturnType<typeof defineSettings>["get"]>>;

/** Clamps the worker limit; a non-number falls back to the default so the queue can never stall. */
function workerLimit(configured: number): number {
  if (!Number.isFinite(configured)) {
    return DEFAULT_MAX_WORKERS;
  }
  return Math.min(MAX_MAX_WORKERS, Math.max(MIN_MAX_WORKERS, Math.floor(configured)));
}

/**
 * The mode a stored setting names, or `fallback` for any value that is
 * not one of bb's modes. The fallback is the setting's own default, never
 * a wider mode, so a damaged value cannot give a thread more access.
 */
function permissionModeOf(configured: unknown, fallback: PermissionMode): PermissionMode {
  return PERMISSION_MODES.find((mode) => mode === configured) ?? fallback;
}

/** The worker ceiling a stored value names; see `permissionModeOf`. */
const workerModeOf = (configured: unknown) =>
  permissionModeOf(configured, DEFAULT_WORKER_PERMISSION_MODE);

/** The ceiling of a new Super Agent chat that a stored value names; see `permissionModeOf`. */
const orchestratorModeOf = (configured: unknown) =>
  permissionModeOf(configured, DEFAULT_ORCHESTRATOR_PERMISSION_MODE);

/** Notice delivery mode with fail-safe default so a damaged setting never drops reports unexpectedly. */
function noticeModeOf(configured: unknown): NoticeMode {
  return NOTICE_MODES.find((mode) => mode === configured) ?? DEFAULT_NOTICE_MODE;
}

/** Idle context hygiene policy with fail-safe default. */
function contextPolicyOf(configured: unknown): ContextPolicy {
  return CONTEXT_POLICIES.find((policy) => policy === configured) ?? DEFAULT_CONTEXT_POLICY;
}

/** Clamps the context reset threshold so an out-of-range value cannot trigger constant resets. */
function contextResetPercentOf(configured: unknown): number {
  if (typeof configured !== "number" || !Number.isFinite(configured)) {
    return DEFAULT_CONTEXT_RESET_PERCENT;
  }
  return Math.min(
    MAX_CONTEXT_RESET_PERCENT,
    Math.max(MIN_CONTEXT_RESET_PERCENT, Math.floor(configured)),
  );
}

/**
 * The settings as the rest of the plugin reads them. Each reader asks for
 * the current stored value at every use, because bb does not reload a
 * plugin when its settings change (seen while dogfooding), and returns a
 * safe value for whatever is stored.
 */
function settingReaders(stored: () => StoredSettings) {
  const allowRestrictedProviders = () => stored().allowRestrictedProviders === true;
  return {
    maxWorkers: () => workerLimit(stored().maxConcurrentWorkers),
    allowRestrictedProviders,
    workerPermissionMode: () => workerModeOf(stored().workerPermissionMode),
    /** Throws for a stored value that cannot be used; see `workerProfileOf`. */
    workerProfile: () =>
      workerProfileOf(
        {
          providerId: stored().workerProvider,
          model: stored().workerModel,
          reasoningLevel: stored().workerReasoningEffort,
        },
        { allowRestricted: allowRestrictedProviders() },
      ),
    orchestratorPermissionMode: () => orchestratorModeOf(stored().orchestratorPermissionMode),
    /** Throws for a stored value that cannot be used; see `orchestratorProfileOf`. */
    orchestratorProfile: () =>
      orchestratorProfileOf(
        {
          providerId: stored().orchestratorProvider,
          model: stored().orchestratorModel,
          reasoningLevel: stored().orchestratorReasoningEffort,
        },
        {
          fallbackProviderId: stored().workerProvider,
          allowRestricted: allowRestrictedProviders(),
        },
      ),
    noticeMode: () => noticeModeOf(stored().orchestratorNoticeMode),
    contextPolicy: () => contextPolicyOf(stored().orchestratorContextPolicy),
    contextResetPercent: () => contextResetPercentOf(stored().orchestratorContextResetPercent),
    /** What the agent tools read; see `ToolSettings`. */
    tools: {
      newProjectSettings: () => ({
        root: stored().newProjectRoot,
        hostId: stored().newProjectHostId,
      }),
      // Only a stored `true` turns the tracking on; a damaged value leaves it off.
      linearTracking: () => stored().linearTracking === true,
    },
  };
}

export { defineSettings, permissionModeOf, settingReaders };
