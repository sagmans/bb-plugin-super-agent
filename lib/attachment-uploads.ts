/**
 * Upload state for files attached in the new Super Agent thread composer.
 *
 * Files go to the project that new Super Agent threads start in, because bb
 * resolves an attachment path against the thread's project. The composer
 * sends only the finished uploads' metadata to `session_create`;
 * the server checks it again (see `src/session-attachments.ts`).
 */

import { useSdk, useSettings } from "@get-bb/plugin-sdk/app";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useCallback, useMemo, useRef, useState } from "react";
import { MAX_SESSION_ATTACHMENTS } from "../src/constants.ts";
import { chatProjectOf } from "../src/personal-project.ts";
import type { SessionAttachment } from "../src/session-attachments.ts";
import { messageOf } from "./action-errors.ts";

/** One file the user added, from pick, paste, or drop until it is sent or removed. */
type AttachmentUpload = { id: string; name: string } & (
  | { status: "uploading" }
  | { status: "ready"; attachment: SessionAttachment }
  | { status: "failed"; error: string }
);

interface AttachmentUploads {
  uploads: readonly AttachmentUpload[];
  /** Finished uploads, in the order the user added them. */
  ready: readonly SessionAttachment[];
  uploading: boolean;
  failed: boolean;
  /** Why the last add was refused (too many files), or null. */
  limitError: string | null;
  addFiles: (files: readonly File[]) => void;
  remove: (id: string) => void;
  clear: () => void;
}

/** An upload that cannot start; the chip shows its message as the failure reason. */
class AttachmentUploadError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AttachmentUploadError";
  }
}

type BrowserSdk = ReturnType<typeof useSdk>;

async function chatProjectId(sdk: BrowserSdk, configuredId: string): Promise<string> {
  const projects = await sdk.projects.list({ includePersonal: true });
  const projectId = chatProjectOf(projects, configuredId);
  if (projectId === undefined) {
    throw new AttachmentUploadError("bb has no personal project to hold Super Agent attachments.");
  }
  return projectId;
}

/** Keeps only the fields `session_create` accepts; the destination project is the source. */
function toSessionAttachment(
  uploaded: Awaited<ReturnType<BrowserSdk["projects"]["attachments"]["upload"]>>,
): SessionAttachment {
  return {
    type: uploaded.type,
    path: uploaded.path,
    name: uploaded.name,
    sizeBytes: uploaded.sizeBytes,
    ...(uploaded.mimeType === undefined ? {} : { mimeType: uploaded.mimeType }),
  };
}

function resolveChatProjectId(
  sdk: BrowserSdk,
  configuredId: string,
  projectIdRef: { current: Promise<string> | null },
): Promise<string> {
  projectIdRef.current ??= chatProjectId(sdk, configuredId).catch((cause: unknown) => {
    projectIdRef.current = null;
    throw cause;
  });
  return projectIdRef.current;
}

async function uploadAttachmentFile(
  sdk: BrowserSdk,
  projectIdOf: () => Promise<string>,
  id: string,
  file: File,
): Promise<AttachmentUpload> {
  try {
    const projectId = await projectIdOf();
    const uploaded = await sdk.projects.attachments.upload({
      projectId,
      clientFile: file,
      ...(file.type === "" ? {} : { mimeType: file.type }),
    });
    return { id, name: file.name, status: "ready", attachment: toSessionAttachment(uploaded) };
  } catch (cause) {
    return { id, name: file.name, status: "failed", error: messageOf(cause) };
  }
}

function partitionFilesForLimit(
  files: readonly File[],
  existingCount: number,
  nextIdRef: { current: number },
): { added: Array<{ id: string; file: File }>; limitError: string | null } {
  const room = MAX_SESSION_ATTACHMENTS - existingCount;
  const accepted = files.slice(0, Math.max(room, 0));
  const limitError =
    accepted.length < files.length
      ? `Attach at most ${MAX_SESSION_ATTACHMENTS} files to one message.`
      : null;
  const added = accepted.map((file) => {
    nextIdRef.current += 1;
    return { id: `upload-${nextIdRef.current}`, file };
  });
  return { added, limitError };
}

function enqueueAcceptedFiles(
  files: readonly File[],
  existingCount: number,
  nextIdRef: { current: number },
  setLimitError: (msg: string | null) => void,
) {
  const { added, limitError } = partitionFilesForLimit(files, existingCount, nextIdRef);
  setLimitError(limitError);
  return added;
}

function useUploadCollection() {
  const [uploads, setUploads] = useState<readonly AttachmentUpload[]>([]);
  const [limitError, setLimitError] = useState<string | null>(null);
  const uploadsRef = useRef<readonly AttachmentUpload[]>([]);

  const commit = useCallback((next: readonly AttachmentUpload[]) => {
    uploadsRef.current = next;
    setUploads(next);
  }, []);
  const settle = useCallback(
    (settled: AttachmentUpload) => {
      commit(uploadsRef.current.map((item) => (item.id === settled.id ? settled : item)));
    },
    [commit],
  );
  const remove = useCallback(
    (id: string) => {
      setLimitError(null);
      commit(uploadsRef.current.filter((item) => item.id !== id));
    },
    [commit],
  );
  const clear = useCallback(() => {
    setLimitError(null);
    commit([]);
  }, [commit]);

  return { uploads, limitError, setLimitError, uploadsRef, commit, settle, remove, clear };
}

function useAttachmentUploads(): AttachmentUploads {
  const sdk = useSdk();
  const stored = useSettings().values?.["orchestratorProjectId"];
  const configuredId = typeof stored === "string" ? stored.trim() : "";
  const projectIdRef = useRef<Promise<string> | null>(null);
  const nextIdRef = useRef(0);
  const state = useUploadCollection();

  const addFiles = useCallback(
    (files: readonly File[]) => {
      const added = enqueueAcceptedFiles(
        files,
        state.uploadsRef.current.length,
        nextIdRef,
        state.setLimitError,
      );
      if (added.length === 0) {
        return;
      }
      state.commit([
        ...state.uploadsRef.current,
        ...added.map(({ id, file }) => ({ id, name: file.name, status: "uploading" as const })),
      ]);
      const projectIdOf = () => resolveChatProjectId(sdk, configuredId, projectIdRef);
      for (const { id, file } of added) {
        uploadAttachmentFile(sdk, projectIdOf, id, file).then(state.settle);
      }
    },
    [sdk, configuredId, state],
  );
  const ready = useMemo(
    () => state.uploads.flatMap((item) => (item.status === "ready" ? [item.attachment] : [])),
    [state.uploads],
  );
  return {
    uploads: state.uploads,
    ready,
    uploading: state.uploads.some((item) => item.status === "uploading"),
    failed: state.uploads.some((item) => item.status === "failed"),
    limitError: state.limitError,
    addFiles,
    remove: state.remove,
    clear: state.clear,
  };
}

export type { AttachmentUpload };
export { useAttachmentUploads };
