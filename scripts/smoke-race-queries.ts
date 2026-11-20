/**
 * What a smoke step reads back from a fake host: the tickets as the UI
 * sees them, and the calls the plugin made to bb. Kept apart from the host
 * itself, which only stages what bb answers.
 */

import type { FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import type { InboxState } from "../src/rpc.ts";
import type { TicketView } from "../src/views.ts";
import { ORCHESTRATOR_ID } from "./smoke-race-host.ts";

/** Open tickets by id, as the UI sees them. */
async function openTickets(harness: FakePluginHarness): Promise<Record<string, TicketView>> {
  const view = (await harness.callRpc("tickets_list", null)) as { tickets: TicketView[] };
  return Object.fromEntries(view.tickets.map((ticket) => [ticket.id, ticket]));
}

/** The stage of every open ticket, by id. */
async function openStages(harness: FakePluginHarness): Promise<Record<string, string>> {
  const tickets = await openTickets(harness);
  return Object.fromEntries(Object.values(tickets).map((ticket) => [ticket.id, ticket.stage]));
}

/** Text of every message the plugin sent to a specific thread. */
function messagesSentTo(harness: FakePluginHarness, threadId: string): string[] {
  return (
    harness.sdk.callsTo("threads.send") as [{ threadId: string; input?: { text?: string }[] }][]
  )
    .filter(([args]) => args.threadId === threadId)
    .map(([args]) => (args.input ?? []).map((part) => part.text ?? "").join("\n"));
}

/** Text of every message the plugin sent to the default orchestrator thread. */
function orchestratorMessages(harness: FakePluginHarness): string[] {
  return messagesSentTo(harness, ORCHESTRATOR_ID);
}

/** How often the plugin called one thread method (such as `threads.archive`) on one thread. */
function threadCalls(harness: FakePluginHarness, method: string, threadId: string): number {
  return (harness.sdk.callsTo(method) as [{ threadId: string }][]).filter(
    ([args]) => args.threadId === threadId,
  ).length;
}

/** Whether the plugin lists a Super Agent thread as archived, as the sidebar reads it. */
async function sessionArchived(harness: FakePluginHarness, threadId: string): Promise<boolean> {
  const inbox = (await harness.callRpc("inbox_state", null)) as InboxState;
  const session = inbox.sessions.find((candidate) => candidate.threadId === threadId);
  if (session === undefined) {
    throw new Error(`${threadId} is not a Super Agent thread`);
  }
  return session.archivedAt !== null;
}

export {
  messagesSentTo,
  openStages,
  openTickets,
  orchestratorMessages,
  sessionArchived,
  threadCalls,
};
