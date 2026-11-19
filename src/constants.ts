/**
 * Every fixed value the plugin relies on lives here, so limits, names and
 * defaults can be tuned in one place and the backend and page stay in step.
 */

/** Storage key for the whole plugin state; the suffix lets a later schema migrate. */
export const STATE_KV_KEY = "state.v1";

/** Realtime channel the page listens on, so ticket lists never go stale. */
export const TICKETS_CHANGED_CHANNEL = "tickets-changed";

/** Title of the single orchestrator thread, shown in the chat header and the sidebar. */
export const ORCHESTRATOR_TITLE = "Super Agent";

/** First message that brings the orchestrator thread to life. */
export const ORCHESTRATOR_BOOT_PROMPT =
  "You are now running as the Super Agent. Reply with one short line that says you are ready for tasks.";

/** Route segment of the plugin page under `/plugins/<pluginId>/`. */
export const NAV_PANEL_PATH = "chat";
/** Sidebar entry of the page; the icon matches the one in package.json. */
export const NAV_PANEL_ID = "super-agent";
export const NAV_PANEL_ICON = "Sparkles";

/**
 * Thread metadata roles. Metadata is untrusted (any client can write it), so
 * it only selects which tools a session sees; every tool call re-checks the
 * caller against server-side state.
 */
export const ROLE_ORCHESTRATOR = "orchestrator";
export const ROLE_WORKER = "worker";

/**
 * Worker workspace types bb accepts: a managed worktree isolates parallel
 * tickets on a git project; an unmanaged workspace runs in the folder of a
 * project with no git branch to branch from.
 */
export const WORKSPACE_MANAGED_WORKTREE = "managed-worktree";
export const WORKSPACE_UNMANAGED = "unmanaged";

/** Tool names; they must be unique across every installed plugin. */
export const TOOL_DISPATCH = "super_agent_dispatch";
export const TOOL_TICKETS = "super_agent_tickets";
export const TOOL_MESSAGE = "super_agent_message";
export const TOOL_CLOSE = "super_agent_close";
export const TOOL_RETRY = "super_agent_retry";
export const TOOL_PROJECTS = "super_agent_projects";
export const TOOL_REPORT = "super_agent_report";

export const ORCHESTRATOR_TOOLS = [
  TOOL_DISPATCH,
  TOOL_TICKETS,
  TOOL_MESSAGE,
  TOOL_CLOSE,
  TOOL_RETRY,
  TOOL_PROJECTS,
] as const;
export const WORKER_TOOLS = [TOOL_REPORT] as const;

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
/** A delivery is one reference (a URL, a branch or a path), never a report. */
export const MAX_DELIVERY_LENGTH = 300;
export const MAX_MESSAGE_LENGTH = 20_000;
export const MAX_SUMMARY_LENGTH = 4000;
export const MAX_QUESTION_LENGTH = 1000;

/** Output bounds: tool results and notices stay short so the orchestrator stays cheap. */
export const NOTICE_EXCERPT_LENGTH = 1500;
export const MAX_PROJECTS_LISTED = 200;
export const MAX_CLOSED_TICKETS_LISTED = 10;
/** Closed tickets beyond this count are dropped from storage, oldest first. */
export const MAX_CLOSED_TICKETS_KEPT = 200;

/** Concurrency defaults and hard bounds for the worker slot setting. */
export const DEFAULT_MAX_WORKERS = 3;
export const MIN_MAX_WORKERS = 1;
export const MAX_MAX_WORKERS = 10;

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
/** Shown to a worker whose ticket cannot be matched, so its instructions never carry unvalidated text. */
export const UNKNOWN_TICKET_ID = "unknown";

/** `bb super-agent` CLI surface; the usage text is shared so help and errors agree. */
export const CLI_NAME = "super-agent";
export const CLI_COMMAND_STATUS = "status";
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
 * bb thread statuses the plugin acts on. A thread is `idle` when it runs
 * no turn: after a turn ended, and after bb restored its workspace.
 */
export const THREAD_STATUS_IDLE = "idle";
/** The status of a thread whose last turn failed. */
export const THREAD_STATUS_FAILED = "error";

/** Summary for a turn that ended with neither a report nor a final message. */
export const NO_FINAL_MESSAGE = "(no final message)";
/** Summary for a worker whose thread was deleted while its ticket was open. */
export const WORKER_DELETED_SUMMARY = "The worker thread was deleted before the ticket closed.";
/** Summary for a turn failure that bb reported without an error message. */
export const TURN_FAILED_SUMMARY = "The worker turn failed without an error message.";

/** Short notes a notice adds after the stage, so the orchestrator knows why it changed. */
export const NOTE_COMPLETED = "the result needs no review; the ticket closed itself";
export const NOTE_NO_REPORT = "ended its turn without a report";
export const NOTE_TURN_FAILED = "turn failed";
export const NOTE_WORKER_DELETED = "worker thread deleted";
export const NOTE_LAUNCH_FAILED = "could not start";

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
/** How long a resume waits for bb to restore the worktree of an archived worker. */
export const WORKSPACE_RESTORE_TIMEOUT_MS = 60_000;
