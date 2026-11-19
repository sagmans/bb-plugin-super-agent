/**
 * The open tickets and the two things the user can ask of one, for every
 * surface of the plugin UI. All of it goes through the plugin's RPC, so
 * the UI can do nothing that the Super Agent's own tools cannot.
 */

import { useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { REALTIME_CONNECTED, TICKETS_CHANGED_CHANNEL } from "../src/constants.ts";
import type { rpcContract, TicketView } from "../src/rpc.ts";
import { clearActionError, messageOf, reportActionError } from "./action-errors.ts";
import {
  currentTickets,
  requestTickets,
  subscribeTickets,
  type TicketsSnapshot,
} from "./ticket-store.ts";

/** Short, plain stage names; the UI never shows internal stage ids. */
const STAGE_LABEL: Record<TicketView["stage"], string> = {
  queued: "Queued",
  working: "Working",
  "needs-answer": "Needs your answer",
  ready: "Ready for review",
  blocked: "Blocked",
  failed: "Failed",
  done: "Done",
};

/**
 * The words of the two ticket buttons. The sidebar section and the thread
 * header show the same buttons, so both take their words from here.
 */
const retryLabel = (ticketId: string) => `Try ${ticketId} again`;
const closeLabel = (ticketId: string) => `Close ${ticketId}`;

/**
 * The shared list of open tickets, asked for again on every change signal
 * from the server. Each surface asks when it appears, because any of them
 * can be the first on screen. It asks again each time the connection
 * comes back: bb does not send the signals it could not deliver, so the
 * list would stay as it was before the connection dropped.
 */
function useTickets(): TicketsSnapshot {
  const rpc = useRpc<typeof rpcContract>();
  const refresh = useCallback(() => requestTickets(rpc), [rpc]);
  const connected = useRealtimeConnectionState() === REALTIME_CONNECTED;
  useEffect(refresh, [refresh]);
  useEffect(() => {
    if (connected) {
      refresh();
    }
  }, [connected, refresh]);
  useRealtime(TICKETS_CHANGED_CHANNEL, refresh);
  return useSyncExternalStore(subscribeTickets, currentTickets);
}

/** What the user can ask of a ticket from a button. */
interface TicketActions {
  close: (ticketId: string) => Promise<void>;
  retry: (ticketId: string) => Promise<void>;
}

/**
 * Close and retry as calls that never reject: a failure or a refusal goes
 * to the shared error text, because bb only logs what a button throws.
 * The ticket list follows by itself: the server signals every change.
 */
function useTicketActions(): TicketActions {
  const rpc = useRpc<typeof rpcContract>();
  return useMemo(
    () => ({
      close: async (ticketId) => {
        try {
          // `closed: false` is a ticket that is already gone; the list shows that.
          await rpc.call("ticket_close", { ticketId });
          clearActionError();
        } catch (cause) {
          reportActionError(`Could not close ${ticketId}: ${messageOf(cause)}`);
        }
      },
      retry: async (ticketId) => {
        try {
          const result = await rpc.call("ticket_retry", { ticketId });
          if (result.retried) {
            clearActionError();
          } else {
            reportActionError(result.reason ?? `Could not try ${ticketId} again.`);
          }
        } catch (cause) {
          reportActionError(`Could not try ${ticketId} again: ${messageOf(cause)}`);
        }
      },
    }),
    [rpc],
  );
}

export { closeLabel, retryLabel, STAGE_LABEL, type TicketActions, useTicketActions, useTickets };
