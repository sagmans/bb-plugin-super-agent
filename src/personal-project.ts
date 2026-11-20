/**
 * The one rule for which bb project holds Super Agent threads: the user's
 * personal project.
 *
 * The server spawns every Super Agent thread there (`orchestrator.ts`), and
 * the browser uploads opening-prompt attachments there
 * (`lib/attachment-uploads.ts`). bb resolves an attachment path against the
 * thread's project, so both sides must pick the same project; one shared rule
 * keeps a later change from moving one side only.
 */

import { PERSONAL_PROJECT_KIND } from "./constants.ts";

/** The id of the personal project among `projects`, or undefined when bb lists none. */
function personalProjectOf(projects: readonly { id: string; kind: string }[]): string | undefined {
  return projects.find((project) => project.kind === PERSONAL_PROJECT_KIND)?.id;
}

export { personalProjectOf };
