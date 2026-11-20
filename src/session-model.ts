/**
 * Per-task Super Agent session schema and pure state transitions.
 *
 * Each prompt started from the "New Super Agent Thread" composer spawns its
 * own hidden orchestrator thread so unrelated projects and issues never mix
 * in one chat. Keeping session shapes and pure array transitions here keeps
 * `tickets.ts` focused on serialization and persistence.
 */

import { z } from "zod";
import {
  MAX_ARCHIVED_SESSIONS_KEPT,
  MAX_SESSION_TITLE_LENGTH,
  MAX_TITLE_LENGTH,
  ORCHESTRATOR_TITLE,
} from "./constants.ts";

/** Line breaks, control chars, and whitespace runs normalized when deriving single-line titles. */
const LINE_BREAK_PATTERN = /\r?\n/u;
const TITLE_CONTROL_PATTERN = /[\p{C}\p{Zl}\p{Zp}]+/gu;
const WHITESPACE_RUN_PATTERN = /\s+/gu;

/** Persisted record for one Super Agent orchestrator thread. */
const sessionSchema = z.object({
  threadId: z.string().min(1),
  title: z.string().min(1).max(MAX_TITLE_LENGTH),
  createdAt: z.number(),
  updatedAt: z.number(),
  archivedAt: z.number().nullable().default(null),
  /** True only for a single pre-upgrade chat migrated automatically from `orchestratorThreadId`. */
  legacy: z.boolean().default(false),
});
type SuperAgentSession = z.infer<typeof sessionSchema>;

/**
 * Derives a compact, single-line session title from the user's opening prompt.
 * Taking the first non-empty line gives immediate, deterministic naming in the
 * sidebar without spending an extra LLM turn before the chat opens.
 */
function deriveSessionTitle(prompt: string): string {
  const firstLine =
    prompt
      .split(LINE_BREAK_PATTERN)
      .map((line) =>
        line.replace(TITLE_CONTROL_PATTERN, " ").replace(WHITESPACE_RUN_PATTERN, " ").trim(),
      )
      .find((line) => line.length > 0) ?? "";
  if (firstLine === "") {
    return ORCHESTRATOR_TITLE;
  }
  return firstLine.length <= MAX_SESSION_TITLE_LENGTH
    ? firstLine
    : `${firstLine.slice(0, MAX_SESSION_TITLE_LENGTH - 1).trimEnd()}…`;
}

/** True when a session is active (visible under the Active tab and eligible for notices). */
function isSessionActive(session: SuperAgentSession): boolean {
  return session.archivedAt === null;
}

/** Sorts sessions newest activity first, breaking ties stably by thread id. */
function bySessionUpdatedDesc(left: SuperAgentSession, right: SuperAgentSession): number {
  const diff = right.updatedAt - left.updatedAt;
  return diff === 0 ? left.threadId.localeCompare(right.threadId) : diff;
}

/** Picks the most recently active session for backward-compatible default-session callers. */
function newestActiveSessionId(sessions: readonly SuperAgentSession[]): string | null {
  const active = sessions.filter(isSessionActive).sort(bySessionUpdatedDesc);
  return active[0]?.threadId ?? null;
}

/** Bumps a session's monotonic activity timestamp so ordering advances even within one millisecond. */
function touchSessionRecord(session: SuperAgentSession, now = Date.now()): void {
  session.updatedAt = Math.max(now, session.updatedAt + 1);
}

/** Registers a newly spawned Super Agent session (or refreshes an existing one) as active. */
function upsertSession(
  sessions: SuperAgentSession[],
  fields: { threadId: string; title: string },
  now = Date.now(),
): SuperAgentSession {
  const safeTitle = deriveSessionTitle(fields.title);
  const existing = sessions.find((candidate) => candidate.threadId === fields.threadId);
  if (existing !== undefined) {
    existing.title = safeTitle;
    existing.archivedAt = null;
    touchSessionRecord(existing, now);
    return existing;
  }
  const created: SuperAgentSession = {
    threadId: fields.threadId,
    title: safeTitle,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    legacy: false,
  };
  sessions.push(created);
  return created;
}

/** Marks a session active and bumps its activity time (auto-unarchiving on user follow-up). */
function markSessionActive(
  sessions: SuperAgentSession[],
  threadId: string,
  now = Date.now(),
): SuperAgentSession | undefined {
  const session = sessions.find((candidate) => candidate.threadId === threadId);
  if (session === undefined) {
    return;
  }
  session.archivedAt = null;
  touchSessionRecord(session, now);
  return session;
}

/** Marks a session archived without deleting history or touching its worker tickets. */
function markSessionArchived(
  sessions: SuperAgentSession[],
  threadId: string,
  archivedAt = Date.now(),
): SuperAgentSession | undefined {
  const session = sessions.find((candidate) => candidate.threadId === threadId);
  if (session === undefined) {
    return;
  }
  if (session.archivedAt === null) {
    session.archivedAt = archivedAt;
    touchSessionRecord(session, archivedAt);
  }
  return session;
}

/** Drops a deleted session from the array so it immediately loses tool authority. */
function deleteSession(sessions: SuperAgentSession[], threadId: string): boolean {
  const index = sessions.findIndex((candidate) => candidate.threadId === threadId);
  if (index === -1) {
    return false;
  }
  sessions.splice(index, 1);
  return true;
}

/** Keeps storage bounded by retaining every active session plus the newest archived sessions. */
function pruneArchivedSessions(sessions: readonly SuperAgentSession[]): SuperAgentSession[] {
  const archived = sessions.filter((session) => !isSessionActive(session));
  const excess = archived.length - MAX_ARCHIVED_SESSIONS_KEPT;
  if (excess <= 0) {
    return [...sessions];
  }
  const drop = new Set(
    archived
      .slice()
      .sort((left, right) => left.updatedAt - right.updatedAt)
      .slice(0, excess)
      .map((session) => session.threadId),
  );
  return sessions.filter((session) => !drop.has(session.threadId));
}

export {
  bySessionUpdatedDesc,
  deleteSession,
  deriveSessionTitle,
  isSessionActive,
  markSessionActive,
  markSessionArchived,
  newestActiveSessionId,
  pruneArchivedSessions,
  type SuperAgentSession,
  sessionSchema,
  upsertSession,
};
