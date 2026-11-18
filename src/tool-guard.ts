/**
 * The trust boundary for orchestrator tools. Every orchestrator tool is
 * registered through `registerOrchestratorTool`, which checks the calling
 * thread against the ticket store before the tool runs. The check cannot be
 * forgotten in a new tool, because a tool body never sees the call until
 * the check has passed.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import { SupervisorError } from "./supervisor-error.ts";
import type { TicketStore } from "./tickets.ts";

const NOT_ORCHESTRATOR = "Only the Super Agent orchestrator thread may use this tool.";

interface ToolResult {
  content: [{ type: "text"; text: string }];
  isError?: boolean;
}

type RegistrationBase = Omit<
  Parameters<BbPluginApi["agents"]["registerTool"]>[0],
  "parameters" | "execute"
>;

/** An orchestrator tool: the body returns the reply text, or throws a refusal. */
type OrchestratorTool<Schema extends z.ZodType> = RegistrationBase & {
  parameters: Schema;
  run: (input: z.output<Schema>) => string | Promise<string>;
};

function ok(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

function refuse(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/** Errors the agent can act on become tool errors; anything else propagates and is logged by bb. */
function asToolError(cause: unknown): ToolResult {
  if (cause instanceof SupervisorError) {
    return refuse(cause.message);
  }
  throw cause;
}

/**
 * Registers a tool only the orchestrator may call. Authority comes from the
 * server-side store, never from thread metadata, which any client can
 * write.
 */
function registerOrchestratorTool<Schema extends z.ZodType>(
  bb: BbPluginApi,
  store: TicketStore,
  { run, ...tool }: OrchestratorTool<Schema>,
): void {
  bb.agents.registerTool({
    ...tool,
    async execute(input: z.output<Schema>, { threadId }) {
      if (threadId !== store.orchestratorThreadId) {
        return refuse(NOT_ORCHESTRATOR);
      }
      try {
        return ok(await run(input));
      } catch (cause) {
        return asToolError(cause);
      }
    },
  });
}

export { ok, refuse, registerOrchestratorTool };
