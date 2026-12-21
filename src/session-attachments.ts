/**
 * Files the user attaches to the opening prompt of a new Super Agent thread.
 *
 * The UI uploads each file into bb's personal project first (the project every
 * Super Agent thread lives in), then hands only the upload's metadata to
 * `session_create`. This module is the trust boundary for that metadata: the
 * RPC input is untrusted, so the schema bounds every field and refuses paths
 * that could reach outside the project's attachment storage. bb itself still
 * resolves and checks the path when the thread starts.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  MAX_ATTACHMENT_MIME_LENGTH,
  MAX_ATTACHMENT_NAME_LENGTH,
  MAX_ATTACHMENT_PATH_LENGTH,
  MAX_SESSION_ATTACHMENTS,
} from "./constants.ts";
import { hasHiddenCharacters, withoutHiddenCharacters, withoutKey } from "./untrusted.ts";

/**
 * A root, a drive, or a scheme such as `file:`. bb reads a path of that form
 * as a path on the machine and does not look for it in the upload folder, so
 * the pattern is bb's own test for it.
 */
const ABSOLUTE_PATH_PATTERN = /^(?:[/\\]|[A-Za-z][A-Za-z0-9+.-]*:)/u;
const PARENT_SEGMENT_PATTERN = /(?:^|[/\\])\.\.(?:[/\\]|$)/u;

/** A project-relative upload path: no absolute roots, schemes, parent hops, or unsafe characters. */
const attachmentPathSchema = z
  .string()
  .min(1)
  .max(MAX_ATTACHMENT_PATH_LENGTH)
  .refine((path) => !ABSOLUTE_PATH_PATTERN.test(path), "Attachment path must be relative.")
  .refine(
    (path) => !PARENT_SEGMENT_PATTERN.test(path),
    "Attachment path must not leave its folder.",
  )
  .refine(
    (path) => !hasHiddenCharacters(path),
    "Attachment path has control or invisible characters.",
  );

/**
 * A name or MIME type that bb shows to the orchestrator beside the file. A
 * line break in it could pass as a new line of the prompt, and a character a
 * person cannot see could hide what it says; `untrusted.ts` owns that set.
 * The label is cleaned and not refused: bb renames the stored file, but the
 * name keeps what the user typed, and an emoji there must not block a send.
 */
function labelSchema(maxLength: number) {
  return z.string().max(maxLength).transform(withoutHiddenCharacters);
}

/** One uploaded file, in the shape `bb.sdk.projects.attachments.upload` returns. */
const sessionAttachmentSchema = z.object({
  type: z.enum(["localFile", "localImage"]),
  path: attachmentPathSchema,
  name: labelSchema(MAX_ATTACHMENT_NAME_LENGTH).refine(
    (name) => name.length > 0,
    "Attachment name has no visible character.",
  ),
  mimeType: labelSchema(MAX_ATTACHMENT_MIME_LENGTH).optional(),
  sizeBytes: z.number().int().nonnegative(),
});

const sessionAttachmentsSchema = z.array(sessionAttachmentSchema).max(MAX_SESSION_ATTACHMENTS);

type SessionAttachment = z.infer<typeof sessionAttachmentSchema>;

type SpawnArgs = Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0];
/** One opening-message part, taken from the SDK so a contract change fails the type check. */
type SpawnInputPart = NonNullable<SpawnArgs["input"]>[number];

/**
 * The opening message as bb prompt parts: the text first, then each file.
 * Images go in as `localImage` so a vision model sees them; other files as
 * `localFile` with the name and size the agent needs to decide how to read them.
 */
function sessionInput(prompt: string, attachments: readonly SessionAttachment[]): SpawnInputPart[] {
  const parts: SpawnInputPart[] = [{ type: "text", text: prompt, mentions: [] }];
  for (const attachment of attachments) {
    if (attachment.type === "localImage") {
      parts.push({ type: "localImage", path: attachment.path });
    } else {
      parts.push({
        type: "localFile",
        path: attachment.path,
        name: attachment.name,
        sizeBytes: attachment.sizeBytes,
        ...(attachment.mimeType === undefined ? {} : { mimeType: attachment.mimeType }),
      });
    }
  }
  return parts;
}

/** The two forms bb takes for a thread's first message; it refuses both at once. */
type OpeningMessage =
  | { prompt: string; input?: never }
  | { input: SpawnInputPart[]; prompt?: never };

/**
 * A text-only opening prompt goes as a plain `prompt`, the form the boot
 * thread and the CLI have always sent; only files need structured `input`.
 */
function openingMessage(prompt: string, attachments: readonly SessionAttachment[]): OpeningMessage {
  return attachments.length === 0 ? { prompt } : { input: sessionInput(prompt, attachments) };
}

/**
 * Takes the notice key out of every label of an attachment. A label reaches
 * the orchestrator beside the prompt, and the prompt loses the key the same
 * way, so a caller that knows the key cannot forge a notice through a file.
 * The path stays as sent: a changed path names no upload, and bb refuses it.
 */
function withoutKeyInLabels(
  attachments: readonly SessionAttachment[],
  noticeKey: string,
): SessionAttachment[] {
  return attachments.map((attachment) => ({
    ...attachment,
    name: withoutKey(attachment.name, noticeKey),
    ...(attachment.mimeType === undefined
      ? {}
      : { mimeType: withoutKey(attachment.mimeType, noticeKey) }),
  }));
}

export type { SessionAttachment };
export { openingMessage, sessionAttachmentsSchema, withoutKeyInLabels };
