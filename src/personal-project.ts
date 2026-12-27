/**
 * The one rule for which bb project holds Super Agent threads: the project
 * named in the `orchestratorProjectId` setting, else the user's personal one.
 *
 * The server spawns every Super Agent thread there (`orchestrator.ts`), and
 * the browser uploads opening-prompt attachments there
 * (`lib/attachment-uploads.ts`). bb resolves an attachment path against the
 * thread's project, so both sides must pick the same project; one shared rule
 * keeps a later change from moving one side only.
 */

import { PERSONAL_PROJECT_KIND } from "./constants.ts";

const TRAILING_SLASHES = /\/+$/u;

interface ProjectFolders {
  id: string;
  sources: readonly { path: string }[];
}

/**
 * The configured project when bb still lists it, so that a deleted project
 * never stops a chat from starting; else the personal project, or undefined
 * when bb lists neither.
 */
function chatProjectOf(
  projects: readonly { id: string; kind: string }[],
  configuredId: string,
): string | undefined {
  if (configuredId !== "" && projects.some((project) => project.id === configuredId)) {
    return configuredId;
  }
  return projects.find((project) => project.kind === PERSONAL_PROJECT_KIND)?.id;
}

/** A path without trailing slashes, so that two spellings of one folder match. */
function folderOf(path: string): string {
  return path.replace(TRAILING_SLASHES, "");
}

/**
 * Whether work in `project` would run in the folder Super Agent chats start
 * in. A worker there could change the settings and hooks those chats load, so
 * neither the chat project nor another project on its folder takes work.
 */
function holdsChats(
  project: ProjectFolders,
  all: readonly ProjectFolders[],
  chatProjectId: string,
): boolean {
  if (chatProjectId === "") {
    return false;
  }
  const chatPaths = new Set(
    all.find(({ id }) => id === chatProjectId)?.sources.map(({ path }) => folderOf(path)),
  );
  return (
    project.id === chatProjectId ||
    project.sources.some(({ path }) => chatPaths.has(folderOf(path)))
  );
}

export { chatProjectOf, holdsChats };
