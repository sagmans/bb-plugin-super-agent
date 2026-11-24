/**
 * Orchestrator dispatch tool and its validated schemas. Kept separate from
 * tools.ts so input validation, Linear issue creation bounds, and project
 * selection stay concise and easy to audit.
 */

import type { BbPluginApi, PluginAgentToolSelection } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  ISSUE_ID_EXAMPLE,
  ISSUE_ID_PATTERN,
  LINEAR_CREATE_DESCRIPTION_MAX_LENGTH,
  LINEAR_CREATE_TITLE_MAX_LENGTH,
  LINEAR_NO_LEADING_DASH_PATTERN,
  LINEAR_PRIORITY_MAX,
  LINEAR_PRIORITY_MIN,
  LINEAR_PROJECT_NAME_MAX_LENGTH,
  LINEAR_SINGLE_LINE_PATTERN,
  LINEAR_TEAM_KEY_PATTERN,
  MAX_ISSUES_PER_TICKET,
  MAX_NOTE_LENGTH,
  MAX_NOTE_WORDS,
  MAX_REQUEST_LENGTH,
  MAX_TITLE_LENGTH,
  PROJECT_NAME_PATTERN,
  THREAD_QUEUED_TEXT,
  TOOL_DETAIL,
  TOOL_DISPATCH,
  WORD_SEPARATOR_PATTERN,
} from "./constants.ts";
import type { CreateIssueDraft } from "./linear-sync.ts";
import {
  createOrReuseNewProject,
  type NewProjectSettings,
  ProjectResolutionError,
  type ResolvedProject,
  resolveExistingProject,
} from "./projects.ts";
import type { Supervisor } from "./supervisor.ts";
import { workerThreadRef } from "./ticket-format.ts";
import { type Ticket, ticketLabel } from "./ticket-model.ts";
import type { TicketStore } from "./tickets.ts";
import { type OrchestratorAuthorizer, registerOrchestratorTool } from "./tool-guard.ts";
import { asData, withoutKey } from "./untrusted.ts";

/** Validated Linear issue identifier shared by dispatch and worker report schemas. */
const issueIdSchema = z
  .string()
  .trim()
  .regex(
    ISSUE_ID_PATTERN,
    `Leave the issue out, or give the identifier only, such as ${ISSUE_ID_EXAMPLE}.`,
  );

/** Bounded list of Linear issue identifiers attached to one ticket. */
const issuesListSchema = z.array(issueIdSchema).max(MAX_ISSUES_PER_TICKET);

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

/**
 * Schema for asking Super Agent to create a Linear issue before launching a worker.
 * Every text field is bounded and checked against CLI flag-injection rules before reaching `bb linear`.
 */
const createIssueSchema = z.object({
  title: z
    .string()
    .trim()
    .min(1)
    .max(LINEAR_CREATE_TITLE_MAX_LENGTH)
    .regex(LINEAR_SINGLE_LINE_PATTERN, "Use a single-line issue title.")
    .regex(LINEAR_NO_LEADING_DASH_PATTERN, "Issue title cannot start with '-'."),
  description: z.string().trim().min(1).max(LINEAR_CREATE_DESCRIPTION_MAX_LENGTH).optional(),
  linearProject: z
    .string()
    .trim()
    .min(1)
    .max(LINEAR_PROJECT_NAME_MAX_LENGTH)
    .regex(LINEAR_SINGLE_LINE_PATTERN, "Use a single-line Linear project name.")
    .regex(LINEAR_NO_LEADING_DASH_PATTERN, "Linear project name cannot start with '-'.")
    .nullable()
    .optional(),
  priority: z.number().int().min(LINEAR_PRIORITY_MIN).max(LINEAR_PRIORITY_MAX).optional(),
  teamKey: z
    .string()
    .trim()
    .regex(LINEAR_TEAM_KEY_PATTERN, "Use a Linear team key such as ASG.")
    .optional(),
});

/** What a dispatch call may hold; every field's rule is in the orchestrator instructions. */
const dispatchParameters = z.object({
  title: z.string().trim().min(1).max(MAX_TITLE_LENGTH),
  request: z.string().trim().min(1).max(MAX_REQUEST_LENGTH),
  note: noteSchema.optional(),
  projectId: z.string().trim().min(1).optional(),
  newProjectName: z
    .string()
    .trim()
    .regex(PROJECT_NAME_PATTERN, "Use a lowercase slug: a-z, 0-9 and -.")
    .optional(),
  issues: issuesListSchema.optional(),
  createIssue: createIssueSchema.optional(),
});

/**
 * The dispatch schema the model sees. It leaves out the `createIssue` fields
 * that the routing rules never ask for and the team's defaults cover, and it
 * shows every field as optional: with its required lists the schema alone
 * nearly fills the size a harness loads directly. The orchestrator
 * instructions name `title` and `request`, and a call that gives the hidden
 * fields or leaves a required one out still meets `dispatchParameters`.
 */
const advertisedDispatchParameters = dispatchParameters.partial().extend({
  createIssue: createIssueSchema.omit({ priority: true, teamKey: true }).partial().optional(),
});

interface DispatchToolContext {
  bb: BbPluginApi;
  store: TicketStore;
  orchestrator: OrchestratorAuthorizer;
  supervisor: Supervisor;
  newProjectSettings: () => NewProjectSettings;
}

function resolveDispatchProject(
  { bb, newProjectSettings }: DispatchToolContext,
  projectId: string | undefined,
  newProjectName: string | undefined,
): Promise<ResolvedProject> {
  if (projectId !== undefined && newProjectName === undefined) {
    return resolveExistingProject(bb.sdk, projectId);
  }
  if (newProjectName !== undefined && projectId === undefined) {
    return createOrReuseNewProject(bb.sdk, newProjectName, newProjectSettings());
  }
  throw new ProjectResolutionError("Give exactly one of projectId or newProjectName.");
}

function sanitizeCreateIssue(
  draft: CreateIssueDraft | undefined,
  noticeKey: string,
): CreateIssueDraft | undefined {
  if (draft === undefined) {
    return;
  }
  const description =
    typeof draft.description === "string" ? withoutKey(draft.description, noticeKey) : undefined;
  return { ...draft, title: withoutKey(draft.title, noticeKey), description };
}

/**
 * The user opens the worker from the dispatch confirmation, so the result
 * always names the thread or says truthfully why there is none: still
 * queued, still starting (another call claimed it), or never started.
 */
function workerThreadLine(ticket: Ticket, key: string): string {
  const ref = workerThreadRef(ticket, key);
  if (ref !== null) {
    return `Worker thread: ${ref}.`;
  }
  if (ticket.stage === "queued") {
    return `${THREAD_QUEUED_TEXT}; ${TOOL_DETAIL} shows it once a slot frees.`;
  }
  if (ticket.stage === "working") {
    return `Worker thread: starting; ${TOOL_DETAIL} shows it shortly.`;
  }
  return "Worker thread: none; no worker was started.";
}

function registerDispatchTool(context: DispatchToolContext): PluginAgentToolSelection {
  const { bb, store, orchestrator, supervisor } = context;
  return registerOrchestratorTool(bb, orchestrator, {
    name: TOOL_DISPATCH,
    // Kept to three words: the orchestrator instructions hold the rules for
    // each field, and the schema alone nearly fills the size a harness loads
    // directly (see `advertisedDispatchParameters`).
    description: "Start one worker.",
    advertised: advertisedDispatchParameters,
    presentation: { label: { pending: "Dispatching ticket", completed: "Dispatched ticket" } },
    parameters: dispatchParameters,
    async run(
      { title, request, note, projectId, newProjectName, issues, createIssue },
      { threadId },
    ) {
      if ((issues?.length ?? 0) > 0 && createIssue !== undefined) {
        throw new ProjectResolutionError("Give either existing issues or createIssue, not both.");
      }
      const project = await resolveDispatchProject(context, projectId, newProjectName);
      const key = store.noticeKey;
      const ticket = await supervisor.dispatch({
        title: withoutKey(title, key),
        request: withoutKey(request, key),
        note: note === undefined ? null : withoutKey(note, key),
        project,
        orchestratorThreadId: threadId,
        issues,
        createIssue: sanitizeCreateIssue(createIssue, key),
      });
      const name = asData(project.name, key);
      const where = project.created ? `new project ${name}` : `project ${name}`;
      const stage = ticket.stage === "queued" ? "queued (all worker slots busy)" : ticket.stage;
      const thread = workerThreadLine(ticket, key);
      return `${ticketLabel(ticket)} ${stage} in ${where}. ${thread} End your turn; a notice arrives when the worker needs the user.`;
    },
  });
}

export { issueIdSchema, issuesListSchema, registerDispatchTool };
