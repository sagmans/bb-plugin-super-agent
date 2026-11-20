/**
 * Sub-path routing for the unified Super Agent `navPanel`.
 *
 * Keeps URL parsing and path building in one place so the sidebar, page-title
 * hook, main panel router, and cross-surface links agree on every route and
 * safely validate percent-encoded route segments from the URL.
 */

import { BB_ENTITY_ID_PATTERN } from "../src/constants.ts";

const SUBPATH_INBOX = "";
const SUBPATH_NEW = "new";
const SUBPATH_THREAD_PREFIX = "thread/";
const EDGE_SLASHES_PATTERN = /^\/+|\/+$/gu;

type SuperAgentRoute =
  | { readonly kind: "inbox" }
  | { readonly kind: "new" }
  | { readonly kind: "thread"; readonly threadId: string };

/** Builds the unencoded `subPath` passed to `navigate.toPluginPanel` for one Super Agent session. */
function sessionSubPath(threadId: string): string {
  return `${SUBPATH_THREAD_PREFIX}${threadId}`;
}

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * Parses a percent-encoded `PluginNavPanelProps["subPath"]` into a validated
 * route. Malformed or unexpected paths fail closed to the Triage Inbox view.
 */
function parseSuperAgentRoute(subPath: string): SuperAgentRoute {
  const normalized = subPath.trim().replace(EDGE_SLASHES_PATTERN, "");
  if (normalized === SUBPATH_INBOX) {
    return { kind: "inbox" };
  }
  if (normalized === SUBPATH_NEW) {
    return { kind: "new" };
  }
  if (!normalized.startsWith(SUBPATH_THREAD_PREFIX)) {
    return { kind: "inbox" };
  }
  const encodedId = normalized.slice(SUBPATH_THREAD_PREFIX.length);
  if (encodedId === "" || encodedId.includes("/")) {
    return { kind: "inbox" };
  }
  const threadId = decodeSegment(encodedId);
  if (threadId === null || !BB_ENTITY_ID_PATTERN.test(threadId)) {
    return { kind: "inbox" };
  }
  return { kind: "thread", threadId };
}

export { parseSuperAgentRoute, SUBPATH_INBOX, SUBPATH_NEW, type SuperAgentRoute, sessionSubPath };
