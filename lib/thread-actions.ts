/**
 * The header buttons of a worker thread: Try again for failed/blocked
 * tickets, and Accept (on ready results) or Stop (on active/other tickets).
 */

import type { PluginThreadActionRegistration } from "@get-bb/plugin-sdk/app";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useMemo } from "react";
import {
  SIDEBAR_SECTION_HIDE_ICON,
  THREAD_ACTION_CLOSE_ICON,
  THREAD_ACTION_CLOSE_ID,
  THREAD_ACTION_GROUP,
  THREAD_ACTION_RETRY_ICON,
  THREAD_ACTION_RETRY_ID,
} from "../src/constants.ts";
import type { TicketView } from "../src/views.ts";
import { type TicketActions, useTicketActions } from "./ticket-actions.ts";
import { acceptLabel, retryLabel, stopLabel, useTickets } from "./tickets.ts";

/** The open tickets by worker thread, with the calls a button runs. */
interface WorkerTickets extends TicketActions {
  byWorker: ReadonlyMap<string, TicketView>;
}

function useWorkerTickets(): WorkerTickets {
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
      label: retryLabel(ticket.displayKey),
      icon: THREAD_ACTION_RETRY_ICON,
      run: async () => {
        await data.retry(ticket.id);
      },
    };
  },
};

const closeTicketAction: PluginThreadActionRegistration<WorkerTickets> = {
  id: THREAD_ACTION_CLOSE_ID,
  title: "Accept or stop ticket",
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
    const isReady = ticket.stage === "ready";
    return {
      label: isReady ? acceptLabel(ticket.displayKey) : stopLabel(ticket.displayKey),
      icon: isReady ? THREAD_ACTION_CLOSE_ICON : SIDEBAR_SECTION_HIDE_ICON,
      run: async () => {
        await data.close(ticket.id);
      },
    };
  },
};

export { closeTicketAction, retryTicketAction };
