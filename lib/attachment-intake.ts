/**
 * Paste and drop intake for the new Super Agent thread composer.
 *
 * Kept apart from the upload state (`attachment-uploads.ts`) because it only
 * decides which browser events carry files; the upload hook owns limits and
 * upload status. The file picker button lives in
 * `components/composer-attachments.tsx`.
 */

import type { ClipboardEvent, RefObject } from "react";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useCallback, useEffect, useState } from "react";

const FILES_DRAG_TYPE = "Files";
/** Clipboard formats that carry markup; a document copy and a web image both have them. */
const RICH_TEXT_TYPES = ["text/html", "text/rtf"] as const;
const PLAIN_TEXT_TYPE = "text/plain";

type TextareaClipboardEvent = ClipboardEvent<HTMLTextAreaElement>;

interface AttachmentIntake {
  /** True while files are dragged over the form, so it can show a drop target. */
  dragging: boolean;
  onPaste: (event: TextareaClipboardEvent) => void;
}

function carriesFiles(transfer: DataTransfer | null): boolean {
  return transfer?.types.includes(FILES_DRAG_TYPE) ?? false;
}

/**
 * True for a copy from a document or a sheet: it carries its text and a
 * picture of it, and the text is what the user pasted, so the picture is not
 * attached. A copied file carries its name as plain text only, and an image
 * copied from a web page carries markup but no text; both are attached.
 */
function carriesFormattedText(clipboard: DataTransfer): boolean {
  return (
    RICH_TEXT_TYPES.some((type) => clipboard.types.includes(type)) &&
    clipboard.getData(PLAIN_TEXT_TYPE).trim() !== ""
  );
}

/**
 * Paste and drop handlers for the composer. Only file payloads are taken; a
 * text drag or a paste of formatted text keeps the browser's own behavior.
 */
function useAttachmentIntake(
  dropTargetRef: RefObject<HTMLElement | null>,
  addFiles: (files: readonly File[]) => void,
  disabled: boolean,
): AttachmentIntake {
  const [dragging, setDragging] = useState(false);

  const onPaste = useCallback(
    (event: TextareaClipboardEvent) => {
      const files = Array.from(event.clipboardData.files);
      if (files.length === 0 || disabled) {
        return;
      }
      if (carriesFormattedText(event.clipboardData)) {
        return;
      }
      event.preventDefault();
      addFiles(files);
    },
    [addFiles, disabled],
  );

  useEffect(() => {
    const target = dropTargetRef.current;
    if (target === null) {
      return;
    }
    const handleDragOver = (event: DragEvent) => {
      if (!carriesFiles(event.dataTransfer)) {
        return;
      }
      event.preventDefault();
      setDragging(true);
    };
    const handleDragLeave = (event: DragEvent) => {
      if (!target.contains(event.relatedTarget as Node | null)) {
        setDragging(false);
      }
    };
    const handleDrop = (event: DragEvent) => {
      if (!carriesFiles(event.dataTransfer)) {
        return;
      }
      event.preventDefault();
      setDragging(false);
      if (!disabled && event.dataTransfer !== null) {
        addFiles(Array.from(event.dataTransfer.files));
      }
    };
    target.addEventListener("dragover", handleDragOver);
    target.addEventListener("dragleave", handleDragLeave);
    target.addEventListener("drop", handleDrop);
    return () => {
      target.removeEventListener("dragover", handleDragOver);
      target.removeEventListener("dragleave", handleDragLeave);
      target.removeEventListener("drop", handleDrop);
    };
  }, [dropTargetRef, addFiles, disabled]);

  return { dragging, onPaste };
}

export { useAttachmentIntake };
