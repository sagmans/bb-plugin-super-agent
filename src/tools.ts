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
  DEFAULT_PROJECTS_LISTED,
  ISSUE_ID_EXAMPLE,
  ISSUE_ID_PATTERN,
  MAX_DELIVERY_LENGTH,
  MAX_NOTE_LENGTH,
  MAX_NOTE_WORDS,
  MAX_PROJECT_QUERY_LENGTH,
  MAX_PROJECTS_LISTED,
  MAX_QUESTION_LENGTH,
  MAX_REQUEST_LENGTH,
  MAX_SUMMARY_LENGTH,
  MAX_TITLE_LENGTH,
  ORCHESTRATOR_TOOLS,
  PROJECT_NAME_PATTERN,
  ROLE_ORCHESTRATOR,
  ROLE_WORKER,
  TICKET_ID_PATTERN,
  TOOL_DISPATCH,
  TOOL_PROJECTS,
  TOOL_REPORT,
  UNKNOWN_TICKET_ID,
  WORD_SEPARATOR_PATTERN,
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
import { REPORT_STATES } from "./ticket-model.ts";
import { registerTicketTools } from "./ticket-tools.ts";
import type { TicketStore } from "./tickets.ts";
import { ok, refuse, registerOrchestratorTool } from "./tool-guard.ts";
import { asData, noticeTag, withoutKey } from "./untrusted.ts";

/**
 * The routing note. The word cap is the host-side half of "the router adds
 * no requirements": a note this short cannot hold a plan or a rewritten
 * request, whatever the orchestrator was told.
 */
const noteSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_NOTE_LENGTH)
  .refine(
    (note) => note.split(WORD_SEPARATOR_PATTERN).length <= MAX_NOTE_WORDS,
    `Keep the note to ${MAX_NOTE_WORDS} words: routing facts only, no requirements or plans.`,
  );

/** The settings the tools read; each is read at its use, because it can change while the plugin runs. */
interface ToolSettings {
  newProjectSettings: () => NewProjectSettings;
  /** Whether workers keep a Linear issue for their ticket; see the `linearTracking` setting. */
  linearTracking: () => boolean;
}

/** What every tool needs, bundled so each registration stays a small function. */
interface ToolContext extends ToolSettings {
  bb: BbPluginApi;
  store: TicketStore;
  supervisor: Supervisor;
}

function registerProjectsTool({ bb, store }: ToolContext): void {
  registerOrchestratorTool(bb, store, {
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

function registerDispatchTool({ bb, store, supervisor, newProjectSettings }: ToolContext): void {
  registerOrchestratorTool(bb, store, {
    name: TOOL_DISPATCH,
    description:
      "Hand one task to a new worker thread and return at once. request holds the user's own words, unchanged; note is optional routing context. Give exactly one of projectId (existing project) or newProjectName (lowercase slug for a new project).",
    presentation: { label: { pending: "Dispatching ticket", completed: "Dispatched ticket" } },
    parameters: z.object({
      title: z.string().trim().min(1).max(MAX_TITLE_LENGTH),
      request: z.string().trim().min(1).max(MAX_REQUEST_LENGTH),
      note: noteSchema.optional(),
      projectId: z.string().trim().min(1).optional(),
      newProjectName: z
        .string()
        .trim()
        .regex(PROJECT_NAME_PATTERN, "Use a lowercase slug: a-z, 0-9 and -.")
        .optional(),
    }),
    async run({ title, request, note, projectId, newProjectName }) {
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
        request: withoutKey(request, store.noticeKey),
        note: note === undefined ? null : withoutKey(note, store.noticeKey),
        project,
      });
      const name = asData(project.name, store.noticeKey);
      const where = project.created ? `new project ${name}` : `project ${name}`;
      const stage = ticket.stage === "queued" ? "queued (all worker slots busy)" : ticket.stage;
      return `${ticket.id} ${stage} in ${where}. End your turn; a notice arrives when the worker needs the user.`;
    },
  });
}

function registerReportTool({ bb, store, linearTracking }: ToolContext): void {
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
      delivery: z.string().trim().min(1).max(MAX_DELIVERY_LENGTH).optional(),
      issue: z
        .string()
        .trim()
        .regex(
          ISSUE_ID_PATTERN,
          `Leave \`issue\` out, or give the identifier only, such as ${ISSUE_ID_EXAMPLE}.`,
        )
        .optional()
        // Every worker sees this field, also with the tracking off, so it says when to fill it.
        .describe("The tracker issue identifier. Leave out unless your instructions ask for it."),
    }),
    async execute({ state, summary, question, delivery, issue }, { threadId }) {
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
        delivery: delivery ?? null,
        // Recorded only while the user tracks tickets. An issue recorded
        // before the tracking was turned off stays on its ticket.
        issue: linearTracking() ? (issue ?? null) : null,
      });
      if (recorded === undefined) {
        return refuse("The ticket was closed before the report was saved. End your turn.");
      }
      return ok("Report recorded. End your turn now.");
    },
  });
}

/**
 * Selection only: metadata decides what a session is offered. Unknown
 * threads get nothing, so other threads never see these tools.
 */
function registerToolSelection({ bb, store, linearTracking }: ToolContext): void {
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
        instructions: orchestratorInstructions(
          noticeTag(store.noticeKey),
          store.openTickets(),
          store.noticeKey,
        ),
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
        instructions: workerInstructions(ticketId, { linear: linearTracking() }),
      };
    }
    return { tools: [], skills: [] };
  });
}

function registerTools(
  bb: BbPluginApi,
  store: TicketStore,
  supervisor: Supervisor,
  settings: ToolSettings,
): void {
  const context: ToolContext = { bb, store, supervisor, ...settings };
  registerProjectsTool(context);
  registerDispatchTool(context);
  registerTicketTools(context);
  registerReportTool(context);
  registerToolSelection(context);
}

export { registerTools };
