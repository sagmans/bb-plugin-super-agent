/**
 * Attachment controls for the new Super Agent thread composer: the file
 * picker button and the list of added files with their upload state.
 *
 * Paste and drop come from `useAttachmentIntake` (`lib/attachment-intake.ts`).
 * Pick, paste, and drop all end in the same `useAttachmentUploads().addFiles`,
 * so every way in gets the same limit and upload rules.
 */

// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { type ChangeEvent, useCallback, useRef } from "react";
import { Button } from "@/components/ui/button.tsx";
import { Icon } from "@/components/ui/icon.tsx";
import type { AttachmentUpload } from "@/lib/attachment-uploads.ts";

const ATTACH_ICON = "Paperclip";
const REMOVE_ICON = "X";
const UPLOADING_ICON = "LoaderCircle";
const FAILED_ICON = "CircleAlert";
const FILE_ICON = "File";

/** Paperclip button that opens the system file picker; accepts any file type. */
function AttachFilesButton({
  disabled,
  onFiles,
}: {
  disabled: boolean;
  onFiles: (files: readonly File[]) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  const openPicker = useCallback(() => inputRef.current?.click(), []);
  const handleChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(event.target.files ?? []);
      // Reset so picking the same file again still fires a change.
      event.target.value = "";
      if (files.length > 0) {
        onFiles(files);
      }
    },
    [onFiles],
  );

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        multiple={true}
        className="sr-only"
        tabIndex={-1}
        aria-hidden={true}
        onChange={handleChange}
      />
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={disabled}
        onClick={openPicker}
        aria-label="Attach files"
      >
        <Icon name={ATTACH_ICON} className="size-3.5" />
        <span>Attach</span>
      </Button>
    </>
  );
}

function uploadIcon(status: AttachmentUpload["status"]): string {
  if (status === "uploading") {
    return UPLOADING_ICON;
  }
  return status === "failed" ? FAILED_ICON : FILE_ICON;
}

function AttachmentChip({
  upload,
  disabled,
  onRemove,
}: {
  upload: AttachmentUpload;
  disabled: boolean;
  onRemove: (id: string) => void;
}) {
  const handleRemove = useCallback(() => onRemove(upload.id), [onRemove, upload.id]);
  const failed = upload.status === "failed";
  return (
    <li
      className={`inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs ${
        failed
          ? "border-destructive/40 bg-destructive/10 text-destructive"
          : "border-border bg-muted text-foreground"
      }`}
      title={upload.status === "failed" ? upload.error : upload.name}
    >
      <Icon
        name={uploadIcon(upload.status)}
        className={`size-3 shrink-0 ${upload.status === "uploading" ? "animate-spin" : ""}`}
      />
      <span className="truncate">{upload.name}</span>
      {failed ? <span className="shrink-0">· upload failed</span> : null}
      <button
        type="button"
        disabled={disabled}
        onClick={handleRemove}
        aria-label={`Remove ${upload.name}`}
        className="shrink-0 rounded-sm text-muted-foreground hover:text-foreground disabled:opacity-50"
      >
        <Icon name={REMOVE_ICON} className="size-3" />
      </button>
    </li>
  );
}

/** Added files and the limit message above the footer; renders nothing when there is neither. */
function AttachmentList({
  uploads,
  limitError,
  disabled,
  onRemove,
}: {
  uploads: readonly AttachmentUpload[];
  limitError: string | null;
  disabled: boolean;
  onRemove: (id: string) => void;
}) {
  if (uploads.length === 0 && limitError === null) {
    return null;
  }
  return (
    <div className="flex flex-col gap-1.5">
      {uploads.length === 0 ? null : (
        <ul aria-label="Attached files" className="flex flex-wrap gap-1.5">
          {uploads.map((upload) => (
            <AttachmentChip
              key={upload.id}
              upload={upload}
              disabled={disabled}
              onRemove={onRemove}
            />
          ))}
        </ul>
      )}
      {limitError === null ? null : (
        <p role="alert" className="text-xs text-destructive">
          {limitError}
        </p>
      )}
    </div>
  );
}

export { AttachFilesButton, AttachmentList };
