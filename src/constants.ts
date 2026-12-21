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
/** Safe identifier form for bb thread and project ids passed to `bb linear` flags. */
export const BB_ENTITY_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/u;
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
