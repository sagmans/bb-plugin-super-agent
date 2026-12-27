/**
 * Agent tools and per-thread tool selection.
 *
 * Orchestrator configuration is authorized server-side (stored sessions plus
 * unforgeable in-flight spawn nonces) so client-writable `pluginMetadata.role`
 * can never expose orchestrator tools or the secret notice key. Worker tool
 * selection may still read `role` to offer `super_agent_report` during startup,
 * and every tool call re-checks the calling thread against server-side state.
 */

import type { BbPluginApi, PluginAgentToolSelection } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { registerAdvertisedTool } from "./advertised-schema.ts";
import {
  ARCHIVED_SELF_TEXT,
  DEFAULT_PROJECTS_LISTED,
  MAX_DELIVERY_LENGTH,
  MAX_PROJECT_QUERY_LENGTH,
  MAX_PROJECTS_LISTED,
  MAX_QUESTION_LENGTH,
  MAX_RELATED_THREADS_PER_TICKET,
  MAX_SUMMARY_LENGTH,
  ORCHESTRATOR_TOOLS,
  ROLE_WORKER,
  THREAD_ID_PATTERN,
  TICKET_ID_PATTERN,
  TOOL_ARCHIVE_SELF,
  TOOL_PROJECTS,
  TOOL_REPORT,
  UNKNOWN_TICKET_ID,
  WORKER_TOOLS,
} from "./constants.ts";
import { issueIdSchema, issuesListSchema, registerDispatchTool } from "./dispatch-tool.ts";
import type { Orchestrator } from "./orchestrator.ts";
import { listProjects, type NewProjectSettings } from "./projects.ts";
import { orchestratorInstructions, workerInstructions } from "./prompts.ts";
import type { Supervisor } from "./supervisor.ts";
import { REPORT_STATES } from "./ticket-model.ts";
import { registerTicketTools } from "./ticket-tools.ts";
import type { TicketStore } from "./tickets.ts";
import { ok, refuse, registerOrchestratorTool } from "./tool-guard.ts";
import { ToolRegistrationError } from "./tool-registration-error.ts";
import { asData, noticeTag } from "./untrusted.ts";

/** The settings the tools read; each is read at its use, because it can change while the plugin runs. */
interface ToolSettings {
  newProjectSettings: () => NewProjectSettings;
  /** Whether Linear-first dispatch and worker tracking are active. */
  linearTracking: () => boolean;
  /** Requests go to the thread that already holds their topic; see the `reuseThreads` setting. */
  reuseThreads: () => boolean;
}

/** What every tool needs, bundled so each registration stays a small function. */
interface ToolContext extends ToolSettings {
  bb: BbPluginApi;
  store: TicketStore;
  orchestrator: Orchestrator;
  supervisor: Supervisor;
}

function registerProjectsTool({ bb, store, orchestrator }: ToolContext): PluginAgentToolSelection {
  return registerOrchestratorTool(bb, orchestrator, {
    name: TOOL_PROJECTS,
    description:
      "List bb projects (id, name, path, git remote) so you can pick where a ticket runs. Pass optional query to filter by name, path or remote when many projects exist.",
    presentation: { label: { pending: "Listing projects", completed: "Listed projects" } },
    parameters: z.object({
      query: z.string().trim().max(MAX_PROJECT_QUERY_LENGTH).optional(),
      limit: z.number().int().min(1).max(MAX_PROJECTS_LISTED).optional(),
    }),
    async run({ query, limit }) {
      const { projects, total } = await listProjects(bb.sdk, {
        query,
        limit: limit ?? DEFAULT_PROJECTS_LISTED,
      });
      if (projects.length === 0) {
        return query
          ? `No projects match ${asData(query, store.noticeKey)}. Retry without query or use newProjectName.`
          : "No projects yet. Use newProjectName.";
      }
      // Names, paths and remotes come from repositories and their owners,
      // not from the plugin, so each reaches the orchestrator as quoted data.
      const key = store.noticeKey;
      const lines = projects.map(
        (project) =>
          `${project.id} | ${asData(project.name, key)} | ${asData(project.path, key)} | ${asData(project.gitRemoteUrl, key)}`,
      );
      if (total > projects.length) {
        lines.push(`Showing ${projects.length} of ${total} projects. Pass query to narrow down.`);
      }
      return lines.join("\n");
    },
  });
}

/**
 * Lets a Super Agent thread archive itself once its tickets are closed.
 * It takes no thread id: the target is always the calling thread, which
 * `registerOrchestratorTool` has already checked against server-side
 * state, so a thread cannot archive another one. The open-ticket refusal
 * lives in `Orchestrator.archiveOwnSession`.
 */
function registerArchiveSelfTool({ bb, orchestrator }: ToolContext): PluginAgentToolSelection {
  return registerOrchestratorTool(bb, orchestrator, {
    name: TOOL_ARCHIVE_SELF,
    description:
      "Archive this Super Agent thread, and only this one, when it has no open tickets and nothing else is pending in this chat. It is refused while a ticket is open. The user can undo it, and a later message here brings the thread back.",
    presentation: {
      label: { pending: "Archiving this thread", completed: "Archived this thread" },
    },
    parameters: z.object({}),
    async run(_input, { threadId }) {
      await orchestrator.archiveOwnSession(threadId);
      return ARCHIVED_SELF_TEXT;
    },
  });
}

/** What a worker may report; the worker instructions say when to fill each field. */
const reportParameters = z.object({
  state: z.enum(REPORT_STATES),
  summary: z.string().trim().min(1).max(MAX_SUMMARY_LENGTH),
  question: z.string().trim().min(1).max(MAX_QUESTION_LENGTH).optional(),
  delivery: z.string().trim().min(1).max(MAX_DELIVERY_LENGTH).optional(),
  // The worker rules say when to fill `issue`, `issues` and `threads`; a
  // description here would push the tool past the advertised budget.
  issue: issueIdSchema.optional(),
  issues: issuesListSchema.optional(),
  threads: z
    .array(z.string().trim().regex(THREAD_ID_PATTERN))
    .max(MAX_RELATED_THREADS_PER_TICKET)
    .optional(),
});

/**
 * The report schema the model sees, with every field optional (see
 * `AdvertisedTool.advertised`). The worker instructions name `state` and `summary`.
 */
const advertisedReportParameters = reportParameters.partial();

function registerReportTool({ bb, store, supervisor }: ToolContext): PluginAgentToolSelection {
  return registerAdvertisedTool(bb, {
    name: TOOL_REPORT,
    description: "Report the ticket state once before each turn ends.",
    advertised: advertisedReportParameters,
    presentation: {
      label: { pending: "Reporting to Super Agent", completed: "Reported to Super Agent" },
    },
    parameters: reportParameters,
    async execute({ state, summary, question, delivery, issue, issues, threads }, { threadId }) {
      const ticket = store.openTicketByWorker(threadId);
      if (ticket === undefined) {
        return refuse("Only the worker of an open Super Agent ticket may report.");
      }
      if (state === "question" && question === undefined) {
        return refuse('State "question" needs the question field.');
      }
      const reportedIssues = [...(issue === undefined ? [] : [issue]), ...(issues ?? [])];
      const recorded = await supervisor.recordWorkerReport(threadId, {
        state,
        summary,
        question: question ?? null,
        delivery: delivery ?? null,
        issues: reportedIssues,
        threads: threads ?? [],
      });
      if (recorded === undefined) {
        return refuse("The ticket was closed before the report was saved. End your turn.");
      }
      return ok("Report recorded. End your turn now.");
    },
  });
}

/** The tools each role may call, as selections that carry the compact schema to advertise. */
interface RoleSelections {
  orchestrator: readonly PluginAgentToolSelection[];
  worker: readonly PluginAgentToolSelection[];
}

/**
 * Per-thread tool and instruction selection.
 * Orchestrator configuration requires server-side session registration or an
 * unforgeable in-flight spawn nonce so no untrusted thread can ever receive
 * orchestrator tools or the secret notice key.
 */
function registerToolSelection(
  { bb, store, orchestrator, linearTracking, reuseThreads }: ToolContext,
  selections: RoleSelections,
): void {
  bb.agents.configure((context) => {
    const { role, ticketId: metadataTicket } = context.pluginMetadata;
    if (orchestrator.authorizeConfigure(context.thread.id, context.pluginMetadata)) {
      return {
        tools: [...selections.orchestrator],
        skills: [],
        instructions: orchestratorInstructions(noticeTag(store.noticeKey), {
          openTickets: store.openTickets(),
          noticeKey: store.noticeKey,
          linearTracking: linearTracking(),
          reuseThreads: reuseThreads(),
          sessionTickets: store.ticketsForSession(context.thread.id),
        }),
      };
    }
    const knownTicket = store.openTicketByWorker(context.thread.id);
    if (knownTicket !== undefined || role === ROLE_WORKER) {
      const ticketId =
        knownTicket?.id ??
        (typeof metadataTicket === "string" && TICKET_ID_PATTERN.test(metadataTicket)
          ? metadataTicket
          : UNKNOWN_TICKET_ID);
      return {
        tools: [...selections.worker],
        skills: [],
        instructions: workerInstructions(ticketId, { linear: linearTracking() }),
      };
    }
    return { tools: [], skills: [] };
  });
}

/**
 * Orders the selections as the role's tool list names them and fails the load
 * when the two differ, so a tool cannot be registered and never offered.
 */
function selectionsFor(
  names: readonly string[],
  registered: readonly PluginAgentToolSelection[],
): PluginAgentToolSelection[] {
  const byName = new Map(registered.map((selection) => [selection.name, selection]));
  const ordered = names.flatMap((name) => byName.get(name) ?? []);
  const matches =
    ordered.length === names.length &&
    registered.length === names.length &&
    new Set(names).size === names.length;
  if (!matches) {
    const found = registered.map((selection) => selection.name);
    throw new ToolRegistrationError(
      `A role lists the tools ${names.join(", ")}, but the registered ones are ${found.join(", ")}.`,
    );
  }
  return ordered;
}

function registerTools(context: ToolContext): void {
  const orchestrator = selectionsFor(ORCHESTRATOR_TOOLS, [
    registerProjectsTool(context),
    registerDispatchTool(context),
    ...registerTicketTools(context),
    registerArchiveSelfTool(context),
  ]);
  const worker = selectionsFor(WORKER_TOOLS, [registerReportTool(context)]);
  registerToolSelection(context, { orchestrator, worker });
}

export { registerTools };
