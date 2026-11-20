/**
 * The trust boundary for orchestrator tools. Every orchestrator tool is
 * registered through `registerOrchestratorTool`, which verifies the calling
 * thread against the server-side orchestrator allowlist before the tool runs.
 * The check cannot be forgotten in a new tool, because a tool body never sees
 * the call until the check has passed.
 */

import type { BbPluginApi, PluginAgentToolSelection } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import { advertisedParameters } from "./advertised-schema.ts";
import { SupervisorError } from "./supervisor-error.ts";

const NOT_ORCHESTRATOR = "Only a Super Agent orchestrator thread may use this tool.";

interface ToolResult {
  content: [{ type: "text"; text: string }];
  isError?: boolean;
}

type RegistrationBase = Omit<
  Parameters<BbPluginApi["agents"]["registerTool"]>[0],
  "parameters" | "execute"
>;

/** Calling thread context passed to an authorized orchestrator tool body. */
interface OrchestratorCallContext {
  threadId: string;
}

/** An orchestrator tool: the body returns the reply text, or throws a refusal. */
type OrchestratorTool<Schema extends z.ZodType> = RegistrationBase & {
  parameters: Schema;
  /** Paths of parameters the tool accepts but does not advertise; see `advertised-schema.ts`. */
  hiddenParameters?: readonly string[];
  run: (input: z.output<Schema>, context: OrchestratorCallContext) => string | Promise<string>;
};

/** Server-side authorization gate for orchestrator threads. */
interface OrchestratorAuthorizer {
  isAuthorizedThread: (threadId: string) => boolean;
}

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
 * Registers a tool only an authorized Super Agent thread may call. Authority
 * comes strictly from the server-side store and in-flight spawn nonce gate,
 * never from client-writable thread metadata. Returns the tool's selection
 * for `bb.agents.configure`, which carries the compact schema to advertise.
 */
function registerOrchestratorTool<Schema extends z.ZodType>(
  bb: BbPluginApi,
  authorizer: OrchestratorAuthorizer,
  { run, hiddenParameters, ...tool }: OrchestratorTool<Schema>,
): PluginAgentToolSelection {
  bb.agents.registerTool({
    ...tool,
    async execute(input: z.output<Schema>, { threadId }) {
      if (!authorizer.isAuthorizedThread(threadId)) {
        return refuse(NOT_ORCHESTRATOR);
      }
      try {
        return ok(await run(input, { threadId }));
      } catch (cause) {
        return asToolError(cause);
      }
    },
  });
  return { name: tool.name, parameters: advertisedParameters(tool.parameters, hiddenParameters) };
}

export { type OrchestratorAuthorizer, ok, refuse, registerOrchestratorTool };
