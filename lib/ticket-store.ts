/**
 * The shared Super Agent inbox snapshot, held once for every surface of the
 * plugin UI. The Triage Inbox panel, navigation badge, sidebar footer,
 * thread-row metadata, thread context card, and header buttons mount in
 * separate React trees; sharing one serialized read prevents N duplicate
 * RPC calls on every realtime tick and prevents out-of-order overwrites.
 */

import { TICKETS_READ_TIMEOUT_MS } from "../src/constants.ts";
import type { InboxState } from "../src/rpc.ts";
import { messageOf } from "./action-errors.ts";

/** The part of bb's RPC client the store needs; any surface can pass its own. */
interface InboxRpc {
  call: (method: "inbox_state") => Promise<InboxState>;
}

/** What every surface reads: the latest inbox state, or why the last read failed. */
interface InboxSnapshot {
  /** Null until the first read completes. */
  inbox: InboxState | null;
  error: string | null;
}

type Listener = () => void;

const READ_TIMEOUT_REASON = "bb did not answer in time.";
const listeners = new Set<Listener>();
let snapshot: InboxSnapshot = { inbox: null, error: null };
let requested = false;
let reading = false;
let stale = false;

function publish(next: InboxSnapshot): void {
  snapshot = next;
  for (const listener of listeners) {
    listener();
  }
}

function read(rpc: InboxRpc): void {
  if (reading) {
    stale = true;
    return;
  }
  reading = true;
  let settled = false;
  // Keep the last good snapshot on failure so the user still sees their tickets beside the error.
  const fail = (reason: string) =>
    settle({ inbox: snapshot.inbox, error: `Could not load Super Agent state: ${reason}` });
  const timer = setTimeout(() => fail(READ_TIMEOUT_REASON), TICKETS_READ_TIMEOUT_MS);
  function settle(next: InboxSnapshot): void {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(timer);
    reading = false;
    publish(next);
    if (stale) {
      stale = false;
      read(rpc);
    }
  }
  rpc.call("inbox_state").then(
    (inbox) => settle({ inbox, error: null }),
    (cause: unknown) => fail(messageOf(cause)),
  );
}

/** Coalesces simultaneous refresh asks from multiple mounted surfaces into one RPC call. */
function requestInbox(rpc: InboxRpc): void {
  if (requested) {
    return;
  }
  requested = true;
  queueMicrotask(() => {
    requested = false;
    read(rpc);
  });
}

function subscribeInbox(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const currentInbox = () => snapshot;

export { currentInbox, type InboxSnapshot, requestInbox, subscribeInbox };
