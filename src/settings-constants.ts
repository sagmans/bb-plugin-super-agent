/**
 * Default model/profile settings, permission ceilings, notice delivery modes,
 * and idle context-hygiene bounds (`src/settings.ts`, `src/worker-profile.ts`,
 * and `components/profile-settings-section.tsx`).
 */

/**
 * bb's permission modes, from the least access to the most; the order
 * is what "narrower" means. The two mode settings accept only these, and
 * every thread the plugin starts names its mode: a thread that names
 * none takes the mode its project last used, which can be `full`.
 */
export const PERMISSION_MODES = ["accept-edits", "auto", "full"] as const;
export const DEFAULT_ORCHESTRATOR_PERMISSION_MODE = "accept-edits";
export const DEFAULT_WORKER_PERMISSION_MODE = "auto";
export const ORCHESTRATOR_MODE_SETTING_LABEL = "Super Agent permission mode";
export const WORKER_MODE_SETTING_LABEL = "Worker permission mode";

export const DEFAULT_WORKER_PROVIDER = "claude-code";
export const DEFAULT_WORKER_MODEL = "claude-opus-5-5";
export const DEFAULT_WORKER_EFFORT = "medium";
export const DEFAULT_ORCHESTRATOR_PROVIDER = DEFAULT_WORKER_PROVIDER;

/**
 * Antigravity ACP provider prefixes whose model catalog in general ACP clients
 * is restricted to first-party Gemini models by Google ACP documentation.
 */
export const ANTIGRAVITY_ACP_PROVIDER_PREFIXES = [
  "agy",
  "antigravity",
  "acp-agy",
  "acp-antigravity",
] as const;
/** Prefix identifying first-party Gemini models allowed on Antigravity ACP providers. */
export const GEMINI_MODEL_ID_PREFIX = "gemini-" as const;
/** Explicit Gemini default pinned when an Antigravity ACP profile omits a model. */
export const DEFAULT_ANTIGRAVITY_GEMINI_MODEL = "gemini-4-neon" as const;

export const WORKER_PROVIDER_SETTING_LABEL = "Worker provider";
export const WORKER_MODEL_SETTING_LABEL = "Worker model";
export const WORKER_EFFORT_SETTING_LABEL = "Worker reasoning effort";
export const ORCHESTRATOR_PROVIDER_SETTING_LABEL = "Super Agent provider";
export const ORCHESTRATOR_MODEL_SETTING_LABEL = "Super Agent model";
export const ORCHESTRATOR_EFFORT_SETTING_LABEL = "Super Agent reasoning effort";

/**
 * How worker completions reach the Super Agent chat. `batched` sends an
 * immediate leading notice when idle and coalesces bursts into one digest;
 * `inbox-only` sends zero chat turns so reports live solely in the Triage
 * Inbox; `immediate` sends every notice one by one.
 */
export const NOTICE_MODES = ["batched", "inbox-only", "immediate"] as const;
export const DEFAULT_NOTICE_MODE = "batched";
export const NOTICE_COALESCE_MS = 3000;

/**
 * Automatic context hygiene for the idle orchestrator thread: compact keeps
 * recent conversational context in a summary, clear starts a clean window
 * backed by the live ticket index, and off leaves maintenance manual.
 */
export const CONTEXT_POLICIES = ["compact", "clear", "off"] as const;
export const DEFAULT_CONTEXT_POLICY = "compact";
export const DEFAULT_CONTEXT_RESET_PERCENT = 50;
export const MIN_CONTEXT_RESET_PERCENT = 20;
export const MAX_CONTEXT_RESET_PERCENT = 85;
/** Minimum gap between automatic context resets so a high fixed baseline cannot loop. */
export const CONTEXT_MAINTENANCE_COOLDOWN_MS = 60_000;
/** Bound context lookups so a slow provider snapshot never stalls idle handling. */
export const CONTEXT_LOOKUP_TIMEOUT_MS = 5000;

/** Longest profile value sent to BB; short provider/model names fit well inside. */
export const WORKER_PROFILE_VALUE_MAX_LENGTH = 200;
/** Disallows control, format, unassigned, and line/paragraph separator characters. */
export const WORKER_PROFILE_VALUE_PATTERN = /^[^\p{C}\p{Zl}\p{Zp}]+$/u;
