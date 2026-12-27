/**
 * Project resolution for dispatches: reuse a project the orchestrator picked,
 * or create a new one when no project matches the task.
 *
 * bb's `projects.create` only registers a path; it does not create the
 * folder (checked in the spike). So the plugin creates the folder on the
 * server machine itself and then confirms through bb that the target host
 * really sees it, which fails closed when the host is a different machine.
 */

import { randomUUID } from "node:crypto";
import { lstat, mkdir, rmdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  CONNECTED_HOST_STATUS,
  DEFAULT_PROJECT_ROOT_DIRNAME,
  DEFAULT_PROJECTS_LISTED,
  HOST_PROBE_DIRNAME_PREFIX,
  MAX_PROJECT_NAME_LENGTH,
  MAX_PROJECTS_LISTED,
  PROJECT_NAME_PATTERN,
} from "./constants.ts";
import { holdsChats } from "./personal-project.ts";
import { SupervisorError } from "./supervisor-error.ts";

/**
 * A dispatch could not find or create its project. It is a kind of
 * SupervisorError, so the tool guard shows its message to the agent.
 */
class ProjectResolutionError extends SupervisorError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProjectResolutionError";
  }
}

type Sdk = BbPluginApi["sdk"];

interface ResolvedProject {
  id: string;
  name: string;
  /** True when this dispatch made a new, empty folder for the project; the worker prompt says so. */
  created: boolean;
  /** A ticket's own clone needs a remote; a project without one is treated as a plain folder. */
  hasGitRemote: boolean;
}

interface ProjectSummary {
  id: string;
  name: string;
  path: string | null;
  gitRemoteUrl: string | null;
}

interface NewProjectSettings {
  /** Absolute folder that holds new projects; empty means `~/super-agent-projects`. */
  root: string;
  /** Host to register new projects on; empty means probe for the server's own machine. */
  hostId: string;
  /** Project that holds Super Agent chats; empty for the personal one. */
  chatProjectId: string;
}

type Project = Awaited<ReturnType<Sdk["projects"]["get"]>>;

/** The folder a project runs in: its default source, else its first one. */
function defaultSource(project: Pick<Project, "sources">): Project["sources"][number] | undefined {
  return project.sources.find((source) => source.isDefault) ?? project.sources[0];
}

function toResolved(
  project: Pick<Project, "id" | "name" | "gitRemoteUrl">,
  created: boolean,
): ResolvedProject {
  return {
    id: project.id,
    name: project.name,
    created,
    hasGitRemote: project.gitRemoteUrl !== null,
  };
}

interface ProjectListResult {
  projects: ProjectSummary[];
  /** Total matching projects before the page cap, so callers know whether to filter. */
  total: number;
}

interface ListProjectsOptions {
  query?: string;
  limit?: number;
}

/** Matches a project by case-insensitive substring on name, path, or git remote. */
function matchesQuery(project: ProjectSummary, needle: string): boolean {
  return (
    project.name.toLowerCase().includes(needle) ||
    (project.path?.toLowerCase().includes(needle) ?? false) ||
    (project.gitRemoteUrl?.toLowerCase().includes(needle) ?? false)
  );
}

function refuseChatProject(): never {
  throw new ProjectResolutionError(
    "Workers cannot run in the project that holds Super Agent chats. Pick another project or a new project name.",
  );
}

/** Work targets only: neither the personal project nor the one that holds Super Agent chats. */
async function listProjects(
  sdk: Sdk,
  chatProjectId: string,
  { query, limit = DEFAULT_PROJECTS_LISTED }: ListProjectsOptions = {},
): Promise<ProjectListResult> {
  const listed = await sdk.projects.list();
  const all = listed
    .filter((project) => project.kind === "standard" && !holdsChats(project, listed, chatProjectId))
    .map((project) => ({
      id: project.id,
      name: project.name ?? "",
      path: defaultSource(project)?.path ?? null,
      gitRemoteUrl: project.gitRemoteUrl,
    }));
  const needle = query?.trim().toLowerCase() ?? "";
  const filtered = needle === "" ? all : all.filter((project) => matchesQuery(project, needle));
  const cap = Math.min(MAX_PROJECTS_LISTED, Math.max(1, Math.floor(limit)));
  return { projects: filtered.slice(0, cap), total: filtered.length };
}

async function resolveExistingProject(
  sdk: Sdk,
  chatProjectId: string,
  projectId: string,
): Promise<ResolvedProject> {
  let project: Project;
  try {
    project = await sdk.projects.get({ projectId });
  } catch (cause) {
    throw new ProjectResolutionError(
      `No project with id ${JSON.stringify(projectId)}. Call the projects tool for valid ids.`,
      { cause },
    );
  }
  if (project.kind !== "standard") {
    throw new ProjectResolutionError(
      "Workers cannot run in the personal project. Pick a standard project or a new project name.",
    );
  }
  if (holdsChats(project, await sdk.projects.list(), chatProjectId)) {
    refuseChatProject();
  }
  return toResolved(project, false);
}

async function createOrReuseNewProject(
  sdk: Sdk,
  name: string,
  settings: NewProjectSettings,
): Promise<ResolvedProject> {
  if (!PROJECT_NAME_PATTERN.test(name)) {
    throw new ProjectResolutionError(
      `Invalid new project name ${JSON.stringify(name)}: use a lowercase slug (a-z, 0-9, -), at most ${MAX_PROJECT_NAME_LENGTH} characters.`,
    );
  }
  const root = projectRoot(settings.root);
  const path = resolve(root, name);
  // Defense in depth: the slug pattern already forbids separators, but the
  // final path must still sit directly inside the configured root.
  const offset = relative(root, path);
  if (offset !== name) {
    throw new ProjectResolutionError(`Refusing project path outside ${root}.`);
  }

  // A project already registered at this path is reused, so a repeated
  // dispatch for the same new project does not create duplicates.
  const listed = await sdk.projects.list();
  const existing = listed.find((candidate) =>
    candidate.sources.some((source) => source.path === path),
  );
  if (existing !== undefined) {
    if (holdsChats(existing, listed, settings.chatProjectId)) {
      refuseChatProject();
    }
    return toResolved(existing, false);
  }

  await ensureRoot(root);
  const hostId = await resolveHostId(sdk, settings.hostId, root);
  const createdFolder = await createProjectFolder(path);
  const seen = await sdk.hosts.pathsExist({ hostId, paths: [path] });
  if (seen.existence[path] !== true) {
    throw new ProjectResolutionError(
      `Created ${path} on the bb server machine, but host ${hostId} cannot see it. Set the plugin's newProjectHostId to the server machine's host.`,
    );
  }
  const project = await sdk.projects.create({
    name,
    source: { type: "local_path", hostId, path },
  });
  // A folder made just now has no git remote yet.
  return toResolved({ id: project.id, name: project.name, gitRemoteUrl: null }, createdFolder);
}

function projectRoot(configured: string): string {
  const trimmed = configured.trim();
  if (trimmed === "") {
    return join(homedir(), DEFAULT_PROJECT_ROOT_DIRNAME);
  }
  if (!isAbsolute(trimmed)) {
    throw new ProjectResolutionError(
      `The newProjectRoot setting must be an absolute path, got ${JSON.stringify(trimmed)}.`,
    );
  }
  return resolve(trimmed);
}

/**
 * The configured host, else bb's own reported server host (`primaryHostId`),
 * else a filesystem probe when the host omits it. Falling back to the probe
 * keeps older bb builds and test harnesses working without guessing a host.
 */
async function resolveHostId(sdk: Sdk, configured: string, root: string): Promise<string> {
  const trimmed = configured.trim();
  if (trimmed !== "") {
    return trimmed;
  }
  const primary = await readPrimaryHostId(sdk);
  if (primary !== null) {
    return primary;
  }
  return probeServerHost(sdk, root);
}

/** Reads `primaryHostId` from bb's system config when available; null lets the probe run. */
async function readPrimaryHostId(sdk: Sdk): Promise<string | null> {
  try {
    const config = await sdk.system.config();
    const id = typeof config?.primaryHostId === "string" ? config.primaryHostId.trim() : "";
    return id === "" ? null : id;
  } catch {
    return null;
  }
}

/**
 * Finds the host that shares the server's filesystem: the server makes a
 * folder with a random name, and only the same machine can see it. Zero or
 * several matches fail closed, because guessing could register the project
 * on a machine that does not hold its files.
 */
async function probeServerHost(sdk: Sdk, root: string): Promise<string> {
  const marker = join(root, `${HOST_PROBE_DIRNAME_PREFIX}${randomUUID()}`);
  try {
    await mkdir(marker);
  } catch (cause) {
    throw new ProjectResolutionError(`Cannot create a host probe folder in ${root}.`, { cause });
  }
  try {
    const hosts = (await sdk.hosts.list()).filter((host) => host.status === CONNECTED_HOST_STATUS);
    // An unreachable host must not block the others; it simply does not match.
    const checks = await Promise.allSettled(
      hosts.map(async (host) => {
        const seen = await sdk.hosts.pathsExist({ hostId: host.id, paths: [marker] });
        return seen.existence[marker] === true ? host.id : null;
      }),
    );
    const matches = checks.flatMap((check) =>
      check.status === "fulfilled" && check.value !== null ? [check.value] : [],
    );
    if (matches.length !== 1) {
      throw new ProjectResolutionError(
        `Cannot tell which host is the bb server machine (${matches.length} hosts matched). Set the plugin's newProjectHostId setting.`,
      );
    }
    return matches[0] as string;
  } finally {
    // rmdir only removes an empty folder, so a mistake here cannot delete files.
    await rmdir(marker).catch(() => undefined);
  }
}

/** Creates the root folder and its parents; an existing non-directory is an error, not something to overwrite. */
async function ensureRoot(path: string): Promise<void> {
  try {
    await mkdir(path, { recursive: true });
  } catch (cause) {
    throw new ProjectResolutionError(`Cannot create ${path}.`, { cause });
  }
  const info = await stat(path);
  if (!info.isDirectory()) {
    throw new ProjectResolutionError(`${path} exists and is not a folder.`);
  }
}

/**
 * Creates the project folder and says whether it is new. A folder that
 * already exists may hold real files, so the worker must not be told it
 * starts empty. A symlink is refused: it could point the worker anywhere.
 */
async function createProjectFolder(path: string): Promise<boolean> {
  try {
    await mkdir(path);
    return true;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "EEXIST") {
      throw new ProjectResolutionError(`Cannot create ${path}.`, { cause });
    }
  }
  const info = await lstat(path);
  if (!info.isDirectory()) {
    throw new ProjectResolutionError(`${path} exists and is not a plain folder.`);
  }
  return false;
}

export {
  createOrReuseNewProject,
  defaultSource,
  listProjects,
  type NewProjectSettings,
  ProjectResolutionError,
  type ProjectSummary,
  type ResolvedProject,
  resolveExistingProject,
};
