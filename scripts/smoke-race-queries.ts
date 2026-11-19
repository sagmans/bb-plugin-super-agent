/**
 * What a smoke step reads back from a fake host: the tickets as the page
 * sees them, and the calls the plugin made to bb. Kept apart from the host
 * itself, which only stages what bb answers.
 */

import type { FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import type { TicketView } from "../src/rpc.ts";
import { ORCHESTRATOR_ID } from "./smoke-race-host.ts";

/** Open tickets by id, as the page sees them. */
async function openTickets(harness: FakePluginHarness): Promise<Record<string, TicketView>> {
  const view = (await harness.callRpc("tickets_list", null)) as { tickets: TicketView[] };
  return Object.fromEntries(view.tickets.map((ticket) => [ticket.id, ticket]));
}

/** The stage of every open ticket, by id. */
async function openStages(harness: FakePluginHarness): Promise<Record<string, string>> {
  const tickets = await openTickets(harness);
  return Object.fromEntries(Object.values(tickets).map((ticket) => [ticket.id, ticket.stage]));
}

/** Text of every message the plugin sent to the orchestrator. */
function orchestratorMessages(harness: FakePluginHarness): string[] {
  return (
    harness.sdk.callsTo("threads.send") as [{ threadId: string; input: { text: string }[] }][]
  )
    .filter(([args]) => args.threadId === ORCHESTRATOR_ID)
    .map(([args]) => args.input.map((part) => part.text).join("\n"));
}

/** How often the plugin called one thread method (such as `threads.archive`) on one thread. */
function threadCalls(harness: FakePluginHarness, method: string, threadId: string): number {
  return (harness.sdk.callsTo(method) as [{ threadId: string }][]).filter(
    ([args]) => args.threadId === threadId,
  ).length;
}

export { openStages, openTickets, orchestratorMessages, threadCalls };
