/**
 * Every fixed value the plugin relies on lives here, so limits, names and
 * defaults can be tuned in one place and the backend and the UI stay in step.
 */

/** Storage key for the whole plugin state; the suffix lets a later schema migrate. */
export const STATE_KV_KEY = "state.v1";

/** Realtime channel the UI listens on, so ticket lists never go stale. */
export const TICKETS_CHANGED_CHANNEL = "tickets-changed";

/** Title of the single orchestrator thread, shown in the chat header and the sidebar. */
export const ORCHESTRATOR_TITLE = "Super Agent";

/** First message that brings the orchestrator thread to life. */
export const ORCHESTRATOR_BOOT_PROMPT =
  "You are now running as the Super Agent. Reply with one short line that says you are ready for tasks.";

/**
 * bb's permission modes, from the least access to the most; the order
 * is what "narrower" means. The two mode settings accept only these, and
 * every thread the plugin starts names its mode: a thread that names
 * none takes the mode its project last used, which can be `full`.
 */
export const PERMISSION_MODES = ["accept-edits", "auto", "full"] as const;
/**
 * The orchestrator only routes: it reads tickets and calls the plugin's
 * tools. It therefore starts in bb's most restricted mode: the agent
 * works inside its own workspace, and the user approves each step beyond
 * it. A provider that allows a plugin's tools in every mode routes
 * without a wait for an approval; a provider that asks for them is what
 * the setting is for.
 */
export const DEFAULT_ORCHESTRATOR_PERMISSION_MODE = "accept-edits";
/**
 * A worker runs with nobody watching, so it should not stop at each
 * step for an approval, and it must not leave its workspace unchecked
 * either: `auto` is bb's own default, with bb's reviewer in place of the
 * user. A provider without `auto` gets the narrower mode, never `full`.
 */
export const DEFAULT_WORKER_PERMISSION_MODE = "auto";
/**
 * The mode settings as the user sees them in bb. A refusal names the
 * setting by its label, so the user knows which value to change.
 */
export const ORCHESTRATOR_MODE_SETTING_LABEL = "Super Agent permission mode";
export const WORKER_MODE_SETTING_LABEL = "Worker permission mode";
/**
 * The profile that new workers run on until the user names another. The
 * owner chose it: with no profile, a worker runs on whatever provider and
 * model bb last used, which nobody chose for this work.
 */
export const DEFAULT_WORKER_PROVIDER = "claude-code";
export const DEFAULT_WORKER_MODEL = "claude-opus-5-5";
export const DEFAULT_WORKER_EFFORT = "medium";
/**
 * Default provider for Super Agent orchestrator chats. Kept explicit so hidden
 * router sessions never silently inherit an unrelated project's default.
 */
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
/**
 * The worker profile settings as the user sees them in bb. A failure
 * names the setting by its label, for the same reason as the mode ones.
 */
export const WORKER_PROVIDER_SETTING_LABEL = "Worker provider";
export const WORKER_MODEL_SETTING_LABEL = "Worker model";
export const WORKER_EFFORT_SETTING_LABEL = "Worker reasoning effort";
/**
 * Orchestrator profile settings. An empty legacy provider falls back to the
 * configured worker provider rather than bb's personal project default.
 */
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
/**
 * Burst window for coalescing rapid worker completions into one digest.
 * Short enough that follow-on completions feel immediate, long enough to
 * fold a wave of parallel workers into a single orchestrator turn.
 */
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
/**
 * The longest profile value the plugin sends to bb. Provider and model
 * ids are short names, so a longer value is a paste error, and it would
 * also flood the log line and the failure text that carry it.
 */
export const WORKER_PROFILE_VALUE_MAX_LENGTH = 200;
/**
 * A profile value holds no control, format, or unassigned character, and
 * no line or paragraph separator, which Unicode keeps in classes of their
 * own. The value goes into a bb request, a log line, and the failure text
 * that the orchestrator reads, and such a character there could forge a
 * line. bb decides which provider, model and effort exist, so nothing
 * else is checked here.
 */
export const WORKER_PROFILE_VALUE_PATTERN = /^[^\p{C}\p{Zl}\p{Zp}]+$/u;
/**
 * The Super Agent section in the sidebar footer. The icon matches the one
 * in package.json and must be a name in bb's own icon set: bb draws its
 * fallback icon for any other name.
 */
export const SIDEBAR_SECTION_ID = "super-agent";
export const SIDEBAR_SECTION_ICON = "Bot";
export const SIDEBAR_SECTION_HIDE_ICON = "X";
export const SIDEBAR_SECTION_KEEP_ICON = "Pin";
/** The dedicated Triage Inbox navPanel in bb's main navigation. */
export const INBOX_PANEL_ID = "triage";
export const INBOX_PANEL_PATH = "inbox";
export const INBOX_PANEL_TITLE = "Super Agent";
export const INBOX_PANEL_ICON = "Bot";
/** Closed tickets shown in the Triage Inbox history tab. */
export const INBOX_MAX_CLOSED_SHOWN = 20;
/**
 * Maximum Needs-you rows shown in the compact sidebar footer before linking
 * to the full Triage Inbox panel, so the footer never crowds the thread list.
 */
export const SIDEBAR_MAX_NEEDS_YOU = 3;
/** Thread row metadata, context segment, and context card slot identifiers for worker threads. */
export const THREAD_ROW_METADATA_ID = "ticket-status";
export const THREAD_CONTEXT_CARD_ROW_ID = "ticket-card";
export const THREAD_CONTEXT_SEGMENT_ID = "ticket-segment";
export const THREAD_CONTEXT_SEGMENT_GROUP = "2_superAgent";
export const SETTINGS_SECTION_PROFILES_ID = "profiles";
/** Content script that applies the Enter-for-newline send keys to every bb composer while this plugin is enabled. */
export const SEND_KEYS_CONTENT_SCRIPT_ID = "send-keys";
/**
 * How long the UI waits for the ticket list. The list is in the server's
 * memory, so an answer takes milliseconds; this only ends a call that a
 * lost connection left open.
 */
export const TICKETS_READ_TIMEOUT_MS = 15_000;
/**
 * The code of an RPC refusal: the request was valid, but the state of bb
 * did not allow it.
 */
export const RPC_REFUSAL_CODE = "conflict";
/** The state of bb's realtime connection in which change signals arrive. */
export const REALTIME_CONNECTED = "connected";
/** Where the browser keeps the user's choice to hide the section at load. */
export const SECTION_HIDDEN_STORAGE_KEY = "super-agent.sidebar-section.hidden";
export const SECTION_HIDDEN_VALUE = "1";
/** The header buttons of a worker thread. Their group keeps the two side by side. */
export const THREAD_ACTION_GROUP = "super-agent";
export const THREAD_ACTION_RETRY_ID = "retry-ticket";
export const THREAD_ACTION_RETRY_ICON = "RotateCcw";
export const THREAD_ACTION_CLOSE_ID = "close-ticket";
export const THREAD_ACTION_CLOSE_ICON = "Check";

/**
 * Thread metadata roles. Metadata is untrusted (any client can write it), so
 * it only selects which tools a session sees; every tool call re-checks the
 * caller against server-side state.
 */
export const ROLE_ORCHESTRATOR = "orchestrator";
export const ROLE_WORKER = "worker";

/**
 * The one worker workspace type the plugin asks bb for: a folder that bb
 * runs in and does not manage. The plugin never asks for a bb managed
 * worktree: a linked worktree shares `.git/config` with the main clone, so
 * one bad git command in a worker changed the user's own checkout.
 */
export const WORKSPACE_UNMANAGED = "unmanaged";

/**
 * Worker clones. A ticket on a git project works in its own clone at
 * `<folder of the main clone>/.clones/<repo>/<ticket id>/`. It sits beside
 * the main clone so the user's path-scoped git identity and signing key
 * apply there too.
 */
export const CLONES_DIRNAME = ".clones";
/** History depth of a new clone: one commit, so a ticket starts fast on a large repository. */
export const CLONE_DEPTH = 1;
/** The remote that a worker clone copies from the main clone. */
export const CLONE_REMOTE = "origin";
/** Found on `PATH`, as for the user's own shell; no path is guessed. */
export const GIT_BIN = "git";
/** A clone talks to the network; a slow remote must not hold a worker slot forever. */
export const GIT_CLONE_TIMEOUT_MS = 300_000;
/** Every other git call reads or writes local files only. */
export const GIT_LOCAL_TIMEOUT_MS = 30_000;
export const GIT_MAX_BUFFER_BYTES = 1_048_576;
/** The most of git's own words that a message or a log line carries. */
export const GIT_ERROR_DETAIL_MAX_CHARS = 2000;
/** The local config key that turns on a repository's own hooks. */
export const GIT_HOOKS_PATH_KEY = "core.hooksPath";
/** The file mode that git gives a submodule in the index. */
export const GIT_SUBMODULE_MODE = "160000";
/** Where a clone keeps the repositories of its submodules, inside `.git`. */
export const GIT_SUBMODULES_DIR = ".git/modules";
/** git's exit code for a config key that is not set. */
export const GIT_CONFIG_UNSET_EXIT = 1;
/**
 * Put before every git command that the plugin runs inside a ticket's
 * clone. The worker can write that clone's config, and git runs programs
 * that a config names (a file-system monitor, a hook). The plugin runs
 * outside the worker's permission mode, so it must run none of them.
 */
export const GIT_IN_CLONE_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "--no-optional-locks",
] as const;
/**
 * The local settings that a clone may hold when the plugin reads its
 * working tree: those of a new clone, and those of a normal commit, fetch
 * and push. Any other setting may name a program that git runs (a filter,
 * a diff or merge driver), so the plugin then keeps the clone unread.
 * An allowlist, because git keeps adding settings that run a program.
 */
export const GIT_INERT_CONFIG_KEYS = [
  /^core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|hookspath)$/u,
  /^remote\..+\.(?:url|pushurl|fetch)$/u,
  /^branch\..+\.(?:remote|merge|rebase|pushremote)$/u,
  /^user\.(?:name|email|signingkey)$/u,
  /^(?:commit|tag)\.gpgsign$/u,
  /^gpg\.format$/u,
  /^push\.(?:default|autosetupremote)$/u,
  /^pull\.(?:rebase|ff)$/u,
] as const;
/** Sign-in data inside a URL (`https://user:token@host`); it must not reach a message or a log. */
export const URL_CREDENTIALS_PATTERN = /(?<=:\/\/)[^/@\s]+@/gu;
/** Stops git from waiting for a password on a terminal that the plugin does not have. */
export const GIT_NO_PROMPT_ENV = { GIT_TERMINAL_PROMPT: "0" } as const;
/**
 * The variables that point git at a repository (`git rev-parse
 * --local-env-vars`). The plugin's git calls never inherit them: a
 * leaked `GIT_DIR` makes git change another repository than the folder it
 * runs in. Variables for sign-in (`GIT_SSH_COMMAND`, `GIT_ASKPASS`) stay.
 */
export const GIT_REPOSITORY_ENV_KEYS = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_CONFIG",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_DIR",
  "GIT_GRAFT_FILE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
  "GIT_REPLACE_REF_BASE",
  "GIT_SHALLOW_FILE",
  "GIT_WORK_TREE",
] as const;

/**
 * bb's mention syntax for a thread. bb renders it as a project-aware link,
 * so the user can open a worker straight from the Super Agent chat.
 */
export const THREAD_MENTION_PREFIX = "@thread:";
/**
 * The shape of a bb thread id. A worker id goes into prompts unquoted so it
 * stays a link; an id of any other shape (a tampered state file) is quoted
 * as data instead, so it can never carry text into a prompt.
 */
export const THREAD_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;

/** Tool names; they must be unique across every installed plugin. */
export const TOOL_DISPATCH = "super_agent_dispatch";
export const TOOL_TICKETS = "super_agent_tickets";
export const TOOL_DETAIL = "super_agent_ticket_detail";
export const TOOL_MESSAGE = "super_agent_message";
export const TOOL_CLOSE = "super_agent_close";
export const TOOL_RETRY = "super_agent_retry";
export const TOOL_PROJECTS = "super_agent_projects";
export const TOOL_REPORT = "super_agent_report";
/** No thread parameter by design: the tool can only ever act on the thread that calls it. */
export const TOOL_ARCHIVE_SELF = "super_agent_archive_thread";

export const ORCHESTRATOR_TOOLS = [
  TOOL_DISPATCH,
  TOOL_TICKETS,
  TOOL_DETAIL,
  TOOL_MESSAGE,
  TOOL_CLOSE,
  TOOL_RETRY,
  TOOL_PROJECTS,
  TOOL_ARCHIVE_SELF,
] as const;
export const WORKER_TOOLS = [TOOL_REPORT] as const;

/**
 * JSON Schema keywords left out of the schema a tool shows to the model; see
 * `advertised-schema.ts`. Each one only limits a value, so the registered zod
 * schema enforces it on the call and the model loses no structure. Keywords
 * that can carry structure are judged by their value in that module.
 */
export const ADVERTISED_DROPPED_KEYWORDS = [
  "$schema",
  "pattern",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minimum",
  "maximum",
] as const;
/**
 * Most UTF-8 bytes a tool may take as Antigravity weighs it: the JSON of its
 * name, description and advertised parameters. Antigravity refuses a larger
 * tool on a server bb passes in, and the model cannot call it even through
 * the on-demand loader. 1.5.13 still loaded 655 characters; 1.5.16 always
 * loaded 470 bytes, refused some tools from 476 and every tool from 484. The
 * harness publishes no number, so the limit keeps a margin below the lowest
 * refusal.
 */
export const ADVERTISED_TOOL_BUDGET_BYTES = 450;

/** Input bounds: keep agent-supplied text from flooding storage or prompts. */
export const MAX_TITLE_LENGTH = 120;
export const MAX_REQUEST_LENGTH = 20_000;
/**
 * The routing note is capped in words, as in dsh-superagent, so the
 * orchestrator cannot turn it into a rewritten request or a work plan. The
 * character bound stops one very long "word" from passing the word cap.
 */
export const MAX_NOTE_WORDS = 30;
export const MAX_NOTE_LENGTH = 400;
/** What separates two words when the routing note is counted. */
export const WORD_SEPARATOR_PATTERN = /\s+/u;
/**
 * An issue identifier as Linear writes it: a short team key, a hyphen
 * and a number. Only this form is stored, so a worker cannot put a
 * sentence or a link where the notice and the UI show an issue. Another
 * tracker needs its own form here.
 */
export const ISSUE_ID_PATTERN = /^[A-Z][A-Z0-9]{0,9}-[0-9]{1,7}$/u;
/** The identifier that the worker rules and a refused report show as the form to give. */
export const ISSUE_ID_EXAMPLE = "ABC-123";
/** Example worker thread id shown in prompts, so the mention format stays in one place. */
export const THREAD_ID_EXAMPLE = "thr_1";
/**
 * What a dispatch result says when the ticket waits for a worker slot. The
 * router repeats it to the user, and the smoke run checks for it.
 */
export const THREAD_QUEUED_TEXT = "Worker thread: none yet";
/** Maximum Linear issues attached to one ticket so storage, prompts, and UI chips stay bounded. */
export const MAX_ISSUES_PER_TICKET = 10;
/**
 * Maximum threads a worker may name as started for its ticket outside its
 * own thread tree (see `Ticket.relatedThreads`). It bounds storage and the
 * archive calls one close makes.
 */
export const MAX_RELATED_THREADS_PER_TICKET = 20;
/** Most thread ids bb takes in one `threadIds` lookup. */
export const MAX_THREAD_IDS_PER_LOOKUP = 200;
/** Team key form accepted when creating a Linear issue explicitly (e.g. `ASG`). */
export const LINEAR_TEAM_KEY_PATTERN = /^[A-Z][A-Z0-9]{0,9}$/u;
/** Extracts the created Linear identifier from `bb linear create` output. */
export const LINEAR_CREATED_ID_PATTERN = /\b(?<id>[A-Z][A-Z0-9]{0,9}-[0-9]{1,7})\b/u;
/** Single-line safe text with no control or line-separator chars for CLI flags and log fields. */
export const LINEAR_SINGLE_LINE_PATTERN = /^[^\p{C}\p{Zl}\p{Zp}]+$/u;
/** Disallows leading hyphens so user or agent titles cannot be mistaken for CLI options. */
export const LINEAR_NO_LEADING_DASH_PATTERN = /^[^-]/u;
/** Safe identifier form for bb thread and project ids passed to `bb linear` flags. */
export const BB_ENTITY_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/u;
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
/** A delivery is one reference (a URL, a branch or a path), never a report. */
export const MAX_DELIVERY_LENGTH = 300;
export const MAX_MESSAGE_LENGTH = 20_000;
/**
 * Bounds for files attached to a new Super Agent thread's opening prompt. bb
 * enforces its own upload size limit; these only cap what the RPC accepts.
 */
export const MAX_SESSION_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_PATH_LENGTH = 1024;
export const MAX_ATTACHMENT_NAME_LENGTH = 255;
export const MAX_ATTACHMENT_MIME_LENGTH = 255;
/** bb's project kind for the user's own projectless space, where Super Agent threads live. */
export const PERSONAL_PROJECT_KIND = "personal";
export const MAX_SUMMARY_LENGTH = 4000;
export const MAX_QUESTION_LENGTH = 1000;

/** Output bounds: tool results and notices stay short so the orchestrator stays cheap. */
export const NOTICE_EXCERPT_LENGTH = 1500;
/**
 * Compact preview length for ticket lists and notices. The full stored summary
 * stays in storage and is returned on demand via `super_agent_ticket_detail`.
 */
export const CARD_SUMMARY_EXCERPT_LENGTH = 280;
/** Request preview cap inside `super_agent_ticket_detail` so huge prompts do not bloat context. */
export const MAX_DETAIL_REQUEST_EXCERPT = 1000;
/** Open tickets injected into the live routing index on each orchestrator turn. */
export const MAX_INDEX_TICKETS = 40;
/** Open and recently closed tickets shown per Super Agent session in its turn prompt. */
export const MAX_SESSION_TICKETS_INDEX = 20;
export const MAX_SESSION_RECENT_CLOSED_INDEX = 10;
/** Hidden bb thread visibility so Super Agent chats live inside the plugin panel, not the main thread list. */
export const SESSION_VISIBILITY_HIDDEN = "hidden" as const;
/** bb's default thread visibility; the plugin only compares against hidden, so scenarios use this to stage a shown thread. */
export const SESSION_VISIBILITY_VISIBLE = "visible" as const;
/** Log message of the load-time legacy-chat check; smoke scenarios wait on it. */
export const LEGACY_CONCEAL_CHECKED_LOG = "legacy super agent session checked";
/** Maximum length of a derived session title shown in the Super Agent sidebar and page header. */
export const MAX_SESSION_TITLE_LENGTH = 80;
/** Archived sessions beyond this count are pruned from storage, oldest update first. */
export const MAX_ARCHIVED_SESSIONS_KEPT = 200;
/** Maximum linked ticket/issue keys returned per Super Agent session row for compact sidebar chips. */
export const MAX_SESSION_PRIMARY_KEYS = 4;
/** Random bytes in the per-spawn authorization nonce for in-flight Super Agent threads. */
export const SPAWN_NONCE_BYTES = 16;
/** Default project page size for `super_agent_projects`; callers pass `query` for large workspaces. */
export const DEFAULT_PROJECTS_LISTED = 50;
export const MAX_PROJECTS_LISTED = 200;
export const MAX_PROJECT_QUERY_LENGTH = 100;
export const MAX_CLOSED_TICKETS_LISTED = 10;
/** Closed tickets beyond this count are dropped from storage, oldest first. */
export const MAX_CLOSED_TICKETS_KEPT = 200;

/** Concurrency defaults and hard bounds for the worker slot setting. */
export const DEFAULT_MAX_WORKERS = 8;
export const MIN_MAX_WORKERS = 1;
export const MAX_MAX_WORKERS = 32;

/** Folder under the home directory that holds projects the plugin creates. */
export const DEFAULT_PROJECT_ROOT_DIRNAME = "super-agent-projects";

/**
 * New project names become folder names: lowercase slug only, so no path
 * separators, dots or traversal can reach the filesystem. The length fits
 * common folder-name and DNS-label limits.
 */
export const MAX_PROJECT_NAME_LENGTH = 63;
export const PROJECT_NAME_PATTERN = new RegExp(
  `^[a-z0-9][a-z0-9-]{0,${MAX_PROJECT_NAME_LENGTH - 1}}$`,
  "u",
);

/**
 * The SDK does not say which host is the server's own machine. A marker
 * folder with this prefix and a random suffix is made in the project root;
 * the one connected host that sees it is that machine. The dot keeps the
 * short-lived marker out of normal folder listings.
 */
export const HOST_PROBE_DIRNAME_PREFIX = ".super-agent-host-probe-";
/** Only hosts in this state can answer a path check. */
export const CONNECTED_HOST_STATUS = "connected";

/** Ticket ids are short and human-readable in chat, e.g. `T-12`. */
export const TICKET_ID_PREFIX = "T-";
export const TICKET_ID_PATTERN = new RegExp(`^${TICKET_ID_PREFIX}\\d{1,6}$`, "u");
/**
 * Accepts either an internal ticket id (`T-12`) or a Linear issue id (`ASG-123`),
 * so tools and CLI commands address tickets by whichever identifier the user sees.
 */
export const TICKET_REF_PATTERN = /^(?:T-\d{1,6}|[A-Z][A-Z0-9]{0,9}-[0-9]{1,7})$/u;
/** Shown to a worker whose ticket cannot be matched, so its instructions never carry unvalidated text. */
export const UNKNOWN_TICKET_ID = "unknown";

/** `bb super-agent` CLI surface; the usage text is shared so help and errors agree. */
export const CLI_NAME = "super-agent";
export const CLI_COMMAND_STATUS = "status";
export const CLI_COMMAND_NEW = "new";
export const CLI_COMMAND_ARCHIVE = "archive";
export const CLI_COMMAND_UNARCHIVE = "unarchive";
export const CLI_COMMAND_SHOW = "show";
export const CLI_COMMAND_CLOSE = "close";
export const CLI_COMMAND_RETRY = "retry";
export const CLI_COMMAND_RESET_CONTEXT = "reset-context";
export const CLI_JSON_FLAG = "--json";
export const CLI_STATUS_USAGE = `bb ${CLI_NAME} ${CLI_COMMAND_STATUS} [${CLI_JSON_FLAG}]`;

/**
 * Marks plugin notices in the orchestrator chat. The full tag carries a
 * random key made once per install and known only to the plugin and the
 * orchestrator's instructions, so a worker cannot write a line that passes
 * as a notice.
 */
export const NOTICE_TAG_LABEL = "super-agent notice";
/** Random bytes in the notice key; 8 bytes make a guess impractical. */
export const NOTICE_KEY_BYTES = 8;
/**
 * Stands in for the notice label or key inside worker text, so a worker (or
 * a repository it read) cannot make its report look like a plugin notice.
 */
export const NOTICE_TAG_REDACTED = "[notice tag removed]";

/**
 * The error code bb's HTTP API gives for a missing or deleted thread. A
 * deleted thread is never returned by a lookup, so this code is how the
 * plugin learns a thread is gone when it missed the delete event.
 */
export const THREAD_NOT_FOUND_CODE = "thread_not_found";
/**
 * The error code bb's HTTP API gives for a request it refused before it
 * did anything, such as a thread whose provider lacks the asked
 * permission mode.
 */
export const REQUEST_REFUSED_CODE = "invalid_request";
/**
 * bb thread statuses the plugin acts on. A thread is `idle` when it runs
 * no turn: after a turn ended, and after bb restored its workspace.
 */
export const THREAD_STATUS_IDLE = "idle";
/** The status of a thread whose last turn failed. */
export const THREAD_STATUS_FAILED = "error";
/** bb's `queuedWork` of a thread with no message waiting to run. */
export const NO_QUEUED_WORK = "none";
/** bb's `queuedWork` of a thread with a message queued behind its turn. */
export const QUEUED_WORK_WAITING = "waiting";

/** Summary for a turn that ended with neither a report nor a final message. */
export const NO_FINAL_MESSAGE = "(no final message)";
/** Summary for a worker whose thread was deleted while its ticket was open. */
export const WORKER_DELETED_SUMMARY = "The worker thread was deleted before the ticket closed.";
/** Summary for a turn failure that neither bb nor the provider gave a cause for. */
export const TURN_FAILED_SUMMARY = "The worker turn failed without an error message.";
/**
 * The thread events that the failure cause lookup reads: bb's own error,
 * the provider's error, and the request that starts a turn, which ends
 * the search.
 */
export const EVENT_SYSTEM_ERROR = "system/error";
export const EVENT_PROVIDER_ERROR = "provider/error";
export const EVENT_TURN_REQUESTED = "client/turn/requested";
/**
 * How many of a thread's newest events of those types the lookup reads.
 * A turn that bb retries inside the provider leaves one error per try, so
 * a few are enough to reach the request of the failed turn.
 */
export const FAILURE_CAUSE_EVENT_LIMIT = 20;
/** The lookup only adds to a failure, so it must not hold the notice and the queue for long. */
export const FAILURE_CAUSE_TIMEOUT_MS = 5000;
/** Says who wrote the text that follows, so nobody reads it as the plugin's or bb's words. */
export const PROVIDER_ERROR_PREFIX = "The provider reported: ";

/** Short notes a notice adds after the stage, so the orchestrator knows why it changed. */
export const NOTE_COMPLETED = "the result needs no review; the ticket closed itself";
export const NOTE_NO_REPORT = "ended its turn without a report";
export const NOTE_TURN_FAILED = "turn failed";
export const NOTE_WORKER_DELETED = "worker thread deleted";
export const NOTE_LAUNCH_FAILED = "could not start";
/**
 * The note for a close that is otherwise silent, because the user made
 * it. Such a close sends a notice only when it leaves the owning Super
 * Agent thread with no open ticket, so the thread can decide to archive
 * itself. See also `WORKER_ARCHIVED_REASON`.
 */
export const NOTE_CLOSED_ON_REQUEST = "closed on request";
/**
 * Added to the plugin's own first line of a notice when its Super Agent
 * thread has no open ticket left. It states the fact and names the tool;
 * how to decide is in the orchestrator instructions, in one place. The
 * archive tool refuses a thread with an open ticket whatever it decides.
 */
export const SESSION_IDLE_PROMPT = `This Super Agent thread has no open tickets left: decide now, as your rules say, whether to archive it with ${TOOL_ARCHIVE_SELF}.`;
/** What the archive tool answers; the turn must end, because the thread is archived now. */
export const ARCHIVED_SELF_TEXT =
  "Archived this Super Agent thread. End your turn now with one short line; the user can undo the archive or write here again to bring it back.";
/** Why the archive tool refused; `open` holds ticket labels the plugin made itself. */
export const archiveRefusedText = (open: string): string =>
  `Not archived: this Super Agent thread still has open tickets (${open}). Leave the thread active.`;
/** The archive tool's answer to a thread that is not an active Super Agent session. */
export const ARCHIVE_NOT_ACTIVE_TEXT = "Not archived: this is not an active Super Agent thread.";
/** The archive tool's answer when the thread stayed archived although a ticket opened meanwhile. */
export const archiveRevertFailedText = (open: string, reason: string): string =>
  `This Super Agent thread is archived although tickets opened meanwhile (${open}), and it could not be restored: ${reason}. Tell the user to restore this thread.`;
/** The archive tool's answer when bb no longer has the thread. */
export const ARCHIVE_THREAD_GONE_TEXT = "Not archived: bb no longer has this thread.";
/**
 * Why a ticket closed when the user archived its worker thread: in the
 * log, and as the note of the notice when that was the thread's last one.
 */
export const WORKER_ARCHIVED_REASON = "the user archived the worker thread";
/**
 * How long bb lets the user undo an archive; a running turn keeps running
 * meanwhile. It is bb's own value (read from bb 0.49.0), which the SDK does
 * not export. An archive closes its ticket only after this time: a close
 * at once would stop a turn that Undo can still bring back, and Undo
 * would return the thread without its ticket.
 */
export const ARCHIVE_UNDO_GRACE_MS = 30_000;
/**
 * A worker that ends a turn with no report while threads it started still
 * run waits for them (see `WaitingWorkers`). When such a thread ends, the
 * worker usually starts its next turn within seconds; its ticket settles
 * only if the worker is still idle after this grace, so the user does not
 * get a "Ready for review" that the next turn takes back.
 */
export const WAITING_WORKER_GRACE_MS = 60_000;
/**
 * A waiting worker is looked at again after this long even when no
 * thread ended meanwhile: a thread it started can be archived or deleted,
 * which bb reports with no turn end. Ten minutes.
 */
export const WAITING_WORKER_RECHECK_MS = 600_000;
/**
 * The longest a worker may wait for threads it started. A thread can run
 * for good (a server or watcher thread) or stay stuck on an offline host;
 * past this, the turn settles as one with no report, so the user hears of
 * it. Twice the 45-minute wait that review rules give one reviewer, for
 * a second review round: two hours.
 */
export const WAITING_WORKER_MAX_WAIT_MS = 7_200_000;
/**
 * Notice delivery. A notice is the only way the user hears of a result, and
 * a send can fail in passing (bb restarts, the host is busy), so it is
 * tried a few times. The waits stay short: the turn end that sent the
 * notice frees its worker slot only afterwards.
 */
export const NOTICE_SEND_ATTEMPTS = 3;
export const NOTICE_RETRY_BASE_MS = 1000;
/** Each wait between tries is this many times the one before it. */
export const BACKOFF_FACTOR = 2;
/** The share of each wait that is random, so callers that failed together do not retry together. */
export const BACKOFF_JITTER_SHARE = 0.5;

/** What a worker reads when the user asks to try its ticket again and no failed turn can be run again. */
export const RETRY_MESSAGE =
  "The user asked to try this ticket again. Continue the work, and report the result as before.";

/**
 * What a worker reads when the user accepts its result while a Linear
 * issue of the ticket is not finished. Only validated issue ids and
 * Linear's fixed state types go in, never a state name, which is
 * untrusted text from Linear.
 */
export const acceptFinishMessage = (pending: string): string =>
  `The user accepted this result. Before the ticket closes, its Linear issues must be finished. Not finished yet: ${pending}. Post the final outcome and evidence on each issue, then move it to the team's completed state. If an issue should stay open (for example, a follow-up meant for later), or the user must decide something first, do not move it: report state "question" with one concrete question. When every issue is finished, report state "ready" again.`;
/** Why an accepted ticket did not close, shown on its card. */
export const acceptHoldText = (pending: string): string =>
  `Accepted, but not closed: Linear issues are not finished (${pending}). Accept again to ask the worker once more, or close anyway to leave them as they are.`;
/** Labels that say who wrote words folded into the request of a ticket waiting for a new worker. */
export const FOLLOW_UP_LABEL = "Follow-up from the user:";
export const ACCEPT_NOTE_LABEL = "Note from the Super Agent plugin, sent when the user accepted:";
/** What the orchestrator tool and the CLI say after a close request. */
export const closedText = (label: string): string => `Closed ${label}.`;
export const acceptingText = (label: string, stage: string): string =>
  `Accepted ${label}, but a Linear issue is not finished, so it stays open: its worker was asked to finish the issues first, and the ticket closes when it reports ready. It is ${stage}. To close it without that, close it again with force.`;
/** The notice note when an accepted ticket closed after its worker finished the Linear issues. */
export const NOTE_ACCEPTED = "accepted; its Linear issues are finished and the ticket closed";
/** The notice note when an accepted ticket stays open because a Linear issue is still not finished. */
export const NOTE_ACCEPT_HELD = "accepted, but a Linear issue is still not finished";
/**
 * bb's error code for a rerun of a turn that already has one waiting. bb's
 * own provider-retry plugin queues such a rerun after a provider failure.
 */
export const RETRY_WAITING_CODE = "retry_already_queued";
/** bb's answer to a rerun that it did not start at once. */
export const RERUN_QUEUED = "queued";
/** Why a failed turn runs again; bb shows it on the queued turn. */
export const RETRY_REASON = "Tried again from the Super Agent";

/**
 * How long one ticket operation waits for the one before it (waking or
 * releasing the same worker). Longer than a workspace restore, so a resume
 * that is still restoring does not make the next caller give up.
 */
export const WORKER_LOCK_WAIT_MS = 120_000;
/** How long a resume waits for bb to restore the workspace of an archived worker. */
export const WORKSPACE_RESTORE_TIMEOUT_MS = 60_000;
