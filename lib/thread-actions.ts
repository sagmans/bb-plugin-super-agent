/**
 * The header buttons of a worker thread: Close, and Try again for a
 * ticket that failed or is blocked. Workers are regular bb threads, so
 * the user decides about a ticket where they read its work, without a
 * trip back to the Super Agent chat.
 */

import type { PluginThreadActionRegistration } from "@get-bb/plugin-sdk/app";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useMemo } from "react";
import {
  THREAD_ACTION_CLOSE_ICON,
  THREAD_ACTION_CLOSE_ID,
  THREAD_ACTION_GROUP,
  THREAD_ACTION_RETRY_ICON,
  THREAD_ACTION_RETRY_ID,
} from "../src/constants.ts";
import type { TicketView } from "../src/rpc.ts";
import {
  closeLabel,
  retryLabel,
  type TicketActions,
  useTicketActions,
  useTickets,
} from "./tickets.ts";

/** The open tickets by worker thread, with the calls a button runs. */
interface WorkerTickets extends TicketActions {
  byWorker: ReadonlyMap<string, TicketView>;
}

/**
 * bb gives the ids of the threads on screen, but the open tickets are
 * few and already in one list, so the whole list is loaded and bb's ids
 * are not needed.
 */
function useWorkerTickets(): WorkerTickets {
  // A failed read shows in the sidebar section; a header has no place for it.
  const { tickets } = useTickets();
  const actions = useTicketActions();
  return useMemo(() => {
    const byWorker = new Map<string, TicketView>();
    for (const ticket of tickets ?? []) {
      if (ticket.workerThreadId !== null) {
        byWorker.set(ticket.workerThreadId, ticket);
      }
    }
    return { byWorker, ...actions };
  }, [tickets, actions]);
}

/**
 * Try again comes first in the group, so bb makes it the main button of
 * a failed ticket; every other open ticket shows Close alone. A thread
 * that is no worker of an open ticket gets no button.
 */
const retryTicketAction: PluginThreadActionRegistration<WorkerTickets> = {
  id: THREAD_ACTION_RETRY_ID,
  title: "Try ticket again",
  icon: THREAD_ACTION_RETRY_ICON,
  group: THREAD_ACTION_GROUP,
  order: 1,
  placement: "header",
  useData: useWorkerTickets,
  item: ({ thread, data }) => {
    const ticket = data.byWorker.get(thread.id);
    if (ticket === undefined || !ticket.canRetry) {
      return null;
    }
    return {
      label: retryLabel(ticket.id),
      icon: THREAD_ACTION_RETRY_ICON,
      run: () => data.retry(ticket.id),
    };
  },
};

const closeTicketAction: PluginThreadActionRegistration<WorkerTickets> = {
  id: THREAD_ACTION_CLOSE_ID,
  title: "Close ticket",
  icon: THREAD_ACTION_CLOSE_ICON,
  group: THREAD_ACTION_GROUP,
  order: 2,
  placement: "header",
  useData: useWorkerTickets,
  item: ({ thread, data }) => {
    const ticket = data.byWorker.get(thread.id);
    if (ticket === undefined) {
      return null;
    }
    return {
      label: closeLabel(ticket.id),
      icon: THREAD_ACTION_CLOSE_ICON,
      run: () => data.close(ticket.id),
    };
  },
};

export { closeTicketAction, retryTicketAction };
