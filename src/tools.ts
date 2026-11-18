/**
 * Agent tools and per-thread tool selection.
 *
 * Two trust rules apply. Tool selection may read thread metadata, because it
 * only decides what a session is offered. Every tool call then re-checks the
 * calling thread against the ticket store, because metadata can be written
 * by any client and must never grant authority. Orchestrator tools get that
 * check from `registerOrchestratorTool`; the worker's report tool checks
 * that the caller is the worker of an open ticket.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  MAX_BRIEF_LENGTH,
  MAX_CLOSED_TICKETS_LISTED,
  MAX_MESSAGE_LENGTH,
  MAX_QUESTION_LENGTH,
  MAX_SUMMARY_LENGTH,
  MAX_TITLE_LENGTH,
  ORCHESTRATOR_TOOLS,
  PROJECT_NAME_PATTERN,
  ROLE_ORCHESTRATOR,
  ROLE_WORKER,
  TICKET_ID_PATTERN,
  TOOL_CLOSE,
  TOOL_DISPATCH,
  TOOL_MESSAGE,
  TOOL_PROJECTS,
  TOOL_REPORT,
  TOOL_TICKETS,
  UNKNOWN_TICKET_ID,
  WORKER_TOOLS,
} from "./constants.ts";
import {
  createOrReuseNewProject,
  listProjects,
  type NewProjectSettings,
  ProjectResolutionError,
  type ResolvedProject,
  resolveExistingProject,
} from "./projects.ts";
import { orchestratorInstructions, workerInstructions } from "./prompts.ts";
import type { Supervisor } from "./supervisor.ts";
import { REPORT_STATES, type Ticket } from "./ticket-model.ts";
import type { TicketStore } from "./tickets.ts";
import { ok, refuse, registerOrchestratorTool } from "./tool-guard.ts";
import { asData, noticeTag, withoutKey } from "./untrusted.ts";

const ticketIdSchema = z.string().regex(TICKET_ID_PATTERN, "Ticket ids look like T-12.");

/** What every tool needs, bundled so each registration stays a small function. */
interface ToolContext {
  bb: BbPluginApi;
  store: TicketStore;
  supervisor: Supervisor;
  /** Read on each dispatch, because the settings can change while the plugin runs. */
  newProjectSettings: () => NewProjectSettings;
}

/** One line per ticket; text others wrote is quoted as data, as in notices. */
function ticketLine(ticket: Ticket, key: string): string {
  const question = ticket.question === null ? "" : ` | question: ${asData(ticket.question, key)}`;
  return `${ticket.id} [${ticket.stage}] ${asData(ticket.title, key)} (project: ${asData(ticket.projectName, key)})${question}`;
}

function registerProjectsTool({ bb, store }: ToolContext): void {
  registerOrchestratorTool(bb, store, {
    name: TOOL_PROJECTS,
    description:
      "List bb projects (id, name, path, git remote) so you can pick where a ticket runs.",
    presentation: { label: { pending: "Listing projects", completed: "Listed projects" } },
    parameters: z.object({}),
    async run() {
      const projects = await listProjects(bb.sdk);
      if (projects.length === 0) {
        return "No projects yet. Use newProjectName.";
      }
      // Names, paths and remotes come from repositories and their owners,
      // not from the plugin, so each reaches the orchestrator as quoted data.
      const key = store.noticeKey;
      return projects
        .map(
          (project) =>
            `${project.id} | ${asData(project.name, key)} | ${asData(project.path, key)} | ${asData(project.gitRemoteUrl, key)}`,
        )
        .join("\n");
    },
  });
}

function registerDispatchTool({ bb, store, supervisor, newProjectSettings }: ToolContext): void {
  registerOrchestratorTool(bb, store, {
    name: TOOL_DISPATCH,
    description:
      "Hand one task to a new worker thread and return at once. Give exactly one of projectId (existing project) or newProjectName (lowercase slug for a new project).",
    presentation: { label: { pending: "Dispatching ticket", completed: "Dispatched ticket" } },
    parameters: z.object({
      title: z.string().trim().min(1).max(MAX_TITLE_LENGTH),
      brief: z.string().trim().min(1).max(MAX_BRIEF_LENGTH),
      projectId: z.string().trim().min(1).optional(),
      newProjectName: z
        .string()
        .trim()
        .regex(PROJECT_NAME_PATTERN, "Use a lowercase slug: a-z, 0-9 and -.")
        .optional(),
    }),
    async run({ title, brief, projectId, newProjectName }) {
      let project: ResolvedProject;
      if (projectId !== undefined && newProjectName === undefined) {
        project = await resolveExistingProject(bb.sdk, projectId);
      } else if (newProjectName !== undefined && projectId === undefined) {
        project = await createOrReuseNewProject(bb.sdk, newProjectName, newProjectSettings());
      } else {
        throw new ProjectResolutionError("Give exactly one of projectId or newProjectName.");
      }
      const ticket = await supervisor.dispatch({
        title: withoutKey(title, store.noticeKey),
        brief: withoutKey(brief, store.noticeKey),
        project,
      });
      const name = asData(project.name, store.noticeKey);
      const where = project.created ? `new project ${name}` : `project ${name}`;
      const stage = ticket.stage === "queued" ? "queued (all worker slots busy)" : ticket.stage;
      return `${ticket.id} ${stage} in ${where}. End your turn; a notice arrives when the worker needs the user.`;
    },
  });
}

function registerTicketsTool({ bb, store }: ToolContext): void {
  registerOrchestratorTool(bb, store, {
    name: TOOL_TICKETS,
    description:
      "Show open tickets and the most recently closed ones. Use it to answer the user, never to wait for a worker.",
    presentation: {
      label: { pending: "Reading tickets", completed: "Read tickets" },
      suppress: true,
    },
    parameters: z.object({}),
    run() {
      const open = store.openTickets();
      const closed = store.recentlyClosed(MAX_CLOSED_TICKETS_LISTED);
      const line = (ticket: Ticket) => ticketLine(ticket, store.noticeKey);
      return [
        `Open (${open.length}):`,
        ...(open.length === 0 ? ["(none)"] : open.map(line)),
        `Recently closed (${closed.length}):`,
        ...(closed.length === 0 ? ["(none)"] : closed.map(line)),
      ].join("\n");
    },
  });
}

function registerMessageTool({ bb, store, supervisor }: ToolContext): void {
  registerOrchestratorTool(bb, store, {
    name: TOOL_MESSAGE,
    description:
      "Pass the user's follow-up or answer to the worker of an existing ticket. It wakes the worker if it is idle, and restarts a ticket whose worker could not start.",
    presentation: { label: { pending: "Messaging worker", completed: "Messaged worker" } },
    parameters: z.object({
      ticketId: ticketIdSchema,
      text: z.string().trim().min(1).max(MAX_MESSAGE_LENGTH),
    }),
    async run({ ticketId, text }) {
      const ticket = await supervisor.message(ticketId, withoutKey(text, store.noticeKey));
      return `Delivered to ${ticket.id}; it is ${ticket.stage}.`;
    },
  });
}

function registerCloseTool({ bb, store, supervisor }: ToolContext): void {
  registerOrchestratorTool(bb, store, {
    name: TOOL_CLOSE,
    description: "Close a ticket that is finished or no longer wanted, and stop its worker.",
    presentation: { label: { pending: "Closing ticket", completed: "Closed ticket" } },
    parameters: z.object({ ticketId: ticketIdSchema }),
    async run({ ticketId }) {
      const ticket = await supervisor.close(ticketId);
      return `Closed ${ticket.id}.`;
    },
  });
}

function registerReportTool({ bb, store }: ToolContext): void {
  bb.agents.registerTool({
    name: TOOL_REPORT,
    description:
      "Report this ticket's state to the Super Agent. Call it once before you end each turn.",
    presentation: {
      label: { pending: "Reporting to Super Agent", completed: "Reported to Super Agent" },
    },
    parameters: z.object({
      state: z.enum(REPORT_STATES),
      summary: z.string().trim().min(1).max(MAX_SUMMARY_LENGTH),
      question: z.string().trim().min(1).max(MAX_QUESTION_LENGTH).optional(),
    }),
    async execute({ state, summary, question }, { threadId }) {
      const ticket = store.openTicketByWorker(threadId);
      if (ticket === undefined) {
        return refuse("Only the worker of an open Super Agent ticket may report.");
      }
      if (state === "question" && question === undefined) {
        return refuse('State "question" needs the question field.');
      }
      const recorded = await store.recordReport(ticket.id, {
        state,
        summary,
        question: question ?? null,
      });
      if (recorded === undefined) {
        return refuse("The ticket was closed before the report was saved. End your turn.");
      }
      return ok("Report recorded. End your turn now; the user is told when it ends.");
    },
  });
}

/**
 * Selection only: metadata decides what a session is offered. Unknown
 * threads get nothing, so other threads never see these tools.
 */
function registerToolSelection({ bb, store }: ToolContext): void {
  bb.agents.configure((context) => {
    const { role, ticketId: metadataTicket } = context.pluginMetadata;
    const known = store.orchestratorThreadId;
    // Metadata counts only while no orchestrator is recorded (first install,
    // or a replacement): its first turn can start before spawn returns.
    // Otherwise a thread that merely claims the role gets nothing, and a
    // known worker never does, so neither sees the keyed instructions.
    const isOrchestrator =
      context.thread.id === known ||
      (known === null &&
        role === ROLE_ORCHESTRATOR &&
        store.openTicketByWorker(context.thread.id) === undefined);
    if (isOrchestrator) {
      return {
        tools: [...ORCHESTRATOR_TOOLS],
        skills: [],
        instructions: orchestratorInstructions(noticeTag(store.noticeKey)),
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
        tools: [...WORKER_TOOLS],
        skills: [],
        instructions: workerInstructions(ticketId),
      };
    }
    return { tools: [], skills: [] };
  });
}

function registerTools(
  bb: BbPluginApi,
  store: TicketStore,
  supervisor: Supervisor,
  newProjectSettings: () => NewProjectSettings,
): void {
  const context: ToolContext = { bb, store, supervisor, newProjectSettings };
  registerProjectsTool(context);
  registerDispatchTool(context);
  registerTicketsTool(context);
  registerMessageTool(context);
  registerCloseTool(context);
  registerReportTool(context);
  registerToolSelection(context);
}

export { registerTools };
