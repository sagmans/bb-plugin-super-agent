/**
 * Validation bounds, patterns, and local `bb linear` CLI constants shared across
 * Linear issue sync, creation, and ticket models.
 */

/** Team key form accepted when creating a Linear issue explicitly (e.g. `ASG`). */
export const LINEAR_TEAM_KEY_PATTERN = /^[A-Z][A-Z0-9]{0,9}$/u;
/** Extracts the created Linear identifier from `bb linear create` output. */
export const LINEAR_CREATED_ID_PATTERN = /\b(?<id>[A-Z][A-Z0-9]{0,9}-[0-9]{1,7})\b/u;
/** Single-line safe text with no control or line-separator chars for CLI flags and log fields. */
export const LINEAR_SINGLE_LINE_PATTERN = /^[^\p{C}\p{Zl}\p{Zp}]+$/u;
/** Disallows leading hyphens so user or agent titles cannot be mistaken for CLI options. */
export const LINEAR_NO_LEADING_DASH_PATTERN = /^[^-]/u;
/** Local bb CLI configuration for delegating Linear writes without storing API keys in this plugin. */
export const LINEAR_CLI_BIN_DEFAULT = "bb";
export const LINEAR_CLI_ENV_KEY = "BB_CLI";
export const BB_PROJECT_ID_ENV_KEY = "BB_PROJECT_ID";
export const MACOS_BB_CLI_FALLBACK =
  "/Applications/bb.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app/host-daemon/dist/bb";
export const LINEAR_CLI_TIMEOUT_MS = 15_000;
export const LINEAR_CLI_MAX_BUFFER_BYTES = 1_048_576;
export const LINEAR_CREATE_TITLE_MAX_LENGTH = 200;
export const LINEAR_CREATE_DESCRIPTION_MAX_LENGTH = 2000;
export const LINEAR_PROJECT_NAME_MAX_LENGTH = 120;
export const LINEAR_PRIORITY_MIN = 0;
export const LINEAR_PRIORITY_MAX = 4;
export const LINEAR_ASSIGNEE_SELF = "me";
/** Where the free-text description starts in `bb linear issue` output. */
export const LINEAR_ISSUE_DESCRIPTION_MARKER = "\nDescription:";
export const LINEAR_STATE_NAME_MAX_LENGTH = 80;
export const LINEAR_STATE_TYPE_MAX_LENGTH = 20;
/**
 * Reads the workflow state line of `bb linear issue <ID>`, such as
 * `State: In Review (started)`. The type in brackets is Linear's own
 * category, which stays the same whatever a team names its columns.
 */
export const LINEAR_ISSUE_STATE_PATTERN = new RegExp(
  `^State: (?<name>[^\\n]{1,${LINEAR_STATE_NAME_MAX_LENGTH}}) \\((?<type>[a-z]{1,${LINEAR_STATE_TYPE_MAX_LENGTH}})\\)$`,
  "mu",
);
/** Linear state types that end an issue; an accepted ticket closes only when every issue has one. */
export const LINEAR_FINISHED_STATE_TYPES: ReadonlySet<string> = new Set(["completed", "canceled"]);
