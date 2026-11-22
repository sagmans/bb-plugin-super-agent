/**
 * Upgrades stored plugin state written by the single-orchestrator version
 * into the multi-session shape before `stateSchema` validates it. Kept
 * apart from the ticket vocabulary because it only reads old shapes and
 * never changes with the current ones.
 */

import { ORCHESTRATOR_TITLE } from "./constants.ts";

/**
 * Backfills `orchestratorThreadId` onto pre-upgrade tickets during legacy
 * migration so they belong to the migrated legacy session across prompts,
 * sidebar counters, and notice routing instead of leaking into newer sessions.
 */
function backfillLegacyTickets(rawTickets: unknown, legacyId: string): unknown {
  if (!Array.isArray(rawTickets)) {
    return rawTickets;
  }
  return rawTickets.map((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) {
      return entry;
    }
    const ticket = entry as Record<string, unknown>;
    if (typeof ticket.orchestratorThreadId === "string" && ticket.orchestratorThreadId.length > 0) {
      return ticket;
    }
    return { ...ticket, orchestratorThreadId: legacyId };
  });
}

/**
 * Migrates single-orchestrator state into the multi-session list on load so
 * existing installs keep their chat history and route legacy tickets cleanly.
 */
function migrateState(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) {
    return raw;
  }
  const record = raw as Record<string, unknown>;
  if ("sessions" in record && record.sessions !== undefined) {
    return record;
  }
  const legacyId =
    typeof record.orchestratorThreadId === "string" && record.orchestratorThreadId.length > 0
      ? record.orchestratorThreadId
      : null;
  if (legacyId === null) {
    return { ...record, sessions: [] };
  }
  const now = Date.now();
  return {
    ...record,
    tickets: backfillLegacyTickets(record.tickets, legacyId),
    sessions: [
      {
        threadId: legacyId,
        title: ORCHESTRATOR_TITLE,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        legacy: true,
      },
    ],
  };
}

export { migrateState };
