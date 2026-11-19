/**
 * The open tickets, held once for every surface of the plugin UI. The
 * sidebar section and each header button of a worker thread mount apart
 * and share no React parent; with a list each, one change on the server
 * would start one read per surface, and two reads that end out of order
 * could leave an old list on screen. Here all surfaces share one list,
 * and the reads run one after another.
 */

import { TICKETS_READ_TIMEOUT_MS } from "../src/constants.ts";
import type { TicketView } from "../src/rpc.ts";
import { messageOf } from "./action-errors.ts";

/** The part of bb's RPC client the store needs; any surface can pass its own. */
interface TicketsRpc {
  call: (method: "tickets_list") => Promise<{ tickets: TicketView[] }>;
}

/** What every surface shows: the list, or why the last read failed. */
interface TicketsSnapshot {
  /** Null until the first read ends. */
  tickets: TicketView[] | null;
  error: string | null;
}

type Listener = () => void;

const READ_TIMEOUT_REASON = "bb did not answer in time.";
const listeners = new Set<Listener>();
let snapshot: TicketsSnapshot = { tickets: null, error: null };
/** True from the moment a read is asked for until it starts; see `requestTickets`. */
let requested = false;
let reading = false;
/** A change arrived during a read, so its result can already be old. */
let stale = false;

function publish(next: TicketsSnapshot): void {
  snapshot = next;
  for (const listener of listeners) {
    listener();
  }
}

function read(rpc: TicketsRpc): void {
  if (reading) {
    stale = true;
    return;
  }
  reading = true;
  let settled = false;
  // The last good list stays after a failure: an old list with the reason
  // beside it tells the user more than an empty one.
  const fail = (reason: string) =>
    settle({ tickets: snapshot.tickets, error: `Could not load the tickets: ${reason}` });
  // Reads run one after another, so a call that never ends would stop
  // every later read. The wait has a limit, and an answer after it is
  // dropped: a newer read may already have a newer list.
  const timer = setTimeout(() => fail(READ_TIMEOUT_REASON), TICKETS_READ_TIMEOUT_MS);
  function settle(next: TicketsSnapshot): void {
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
  rpc.call("tickets_list").then(
    (result) => settle({ tickets: result.tickets, error: null }),
    (cause: unknown) => fail(messageOf(cause)),
  );
}

/**
 * Asks for a fresh list. One change signal reaches every mounted surface
 * in the same moment, so the asks of one moment become one read.
 */
function requestTickets(rpc: TicketsRpc): void {
  if (requested) {
    return;
  }
  requested = true;
  queueMicrotask(() => {
    requested = false;
    read(rpc);
  });
}

/** Calls `listener` on every change; returns the function that stops it. */
function subscribeTickets(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const currentTickets = () => snapshot;

export { currentTickets, requestTickets, subscribeTickets, type TicketsSnapshot };
