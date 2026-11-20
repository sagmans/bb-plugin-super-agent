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

const ABSOLUTE_PATH_PATTERN = /^(?:[/\\]|[A-Za-z]:)/u;
const PARENT_SEGMENT_PATTERN = /(?:^|[/\\])\.\.(?:[/\\]|$)/u;
const CONTROL_CHARACTER_PATTERN = /\p{Cc}/u;

/** A project-relative upload path: no absolute roots, parent hops, or control characters. */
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
    (path) => !CONTROL_CHARACTER_PATTERN.test(path),
    "Attachment path has control characters.",
  );

/**
 * A name or MIME type that bb shows to the orchestrator beside the file. A
 * line break in it could pass as a new line of the prompt.
 */
function labelSchema(maxLength: number) {
  return z
    .string()
    .max(maxLength)
    .refine(
      (label) => !CONTROL_CHARACTER_PATTERN.test(label),
      "Control characters are not allowed.",
    );
}

/** One uploaded file, in the shape `bb.sdk.projects.attachments.upload` returns. */
const sessionAttachmentSchema = z.object({
  type: z.enum(["localFile", "localImage"]),
  path: attachmentPathSchema,
  name: labelSchema(MAX_ATTACHMENT_NAME_LENGTH).min(1),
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
      continue;
    }
    parts.push({
      type: "localFile",
      path: attachment.path,
      name: attachment.name,
      sizeBytes: attachment.sizeBytes,
      ...(attachment.mimeType === undefined ? {} : { mimeType: attachment.mimeType }),
    });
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

export type { SessionAttachment };
export { openingMessage, sessionAttachmentsSchema };
