/**
 * Bare draft composer for starting a new hidden Super Agent thread (`subPath === "new"`).
 *
 * Intentionally omits provider, model, reasoning-effort, and project pickers so
 * dispatching a task stays friction-free and always honors the configured Super
 * Agent defaults. No thread exists until the user explicitly sends.
 *
 * Enter adds a newline; Cmd/Ctrl+Enter or Cmd/Ctrl+S sends (see `lib/composer-keys.ts`).
 * Files can be picked, pasted, or dropped; they upload at once and go out with
 * the opening prompt.
 */

import {
  useBbNavigate,
  experimental_VoiceInputTextarea as VoiceInputTextarea,
} from "@get-bb/plugin-sdk/app";
import type { KeyboardEvent, RefObject, SubmitEvent } from "react";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useCallback, useRef, useState } from "react";
import { AttachFilesButton, AttachmentList } from "@/components/composer-attachments.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Icon } from "@/components/ui/icon.tsx";
import { useActionError } from "@/lib/action-errors.ts";
import { useAttachmentIntake } from "@/lib/attachment-intake.ts";
import { useAttachmentUploads } from "@/lib/attachment-uploads.ts";
import { ownComposerAction, sendShortcutLabel } from "@/lib/composer-keys.ts";
import { useAppWideSendKeys } from "@/lib/send-keys-overlay.ts";
import { sessionSubPath } from "@/lib/session-routes.ts";
import { useTicketActions } from "@/lib/ticket-actions.ts";
import { INBOX_PANEL_PATH, MAX_MESSAGE_LENGTH, SIDEBAR_SECTION_ICON } from "../src/constants.ts";

const COMPOSER_TEXTAREA_ID = "super-agent-new-session-prompt";
const COMPOSER_HINT_ID = "super-agent-new-session-hint";
const COMPOSER_ROWS = 4;
const IME_POST_COMPOSITION_GRACE_MS = 50;
const SEND_ICON = "Send";

type FormSubmitEvent = SubmitEvent<HTMLFormElement>;
type TextareaKeyEvent = KeyboardEvent<HTMLTextAreaElement>;

/** What the footer hint says; uploads and voice input explain why Send waits. */
function footerHint(
  voiceActive: boolean,
  uploading: boolean,
  uploadFailed: boolean,
  usesPluginKeys: boolean,
): string {
  if (voiceActive) {
    return "Listening for voice input…";
  }
  if (uploading) {
    return "Uploading attachments…";
  }
  if (uploadFailed) {
    return "Remove failed attachments to send";
  }
  return usesPluginKeys
    ? `${sendShortcutLabel()} to send · Enter for newline`
    : `Enter to send · ${sendShortcutLabel()} for newline`;
}

/** Title, defaults note, and the last action error above the composer form. */
function ComposerIntro({ actionError }: { actionError: string | null }) {
  return (
    <>
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-2 text-foreground">
          <Icon name={SIDEBAR_SECTION_ICON} className="size-5 shrink-0" />
          <h1 className="text-lg font-semibold tracking-tight">New Super Agent Thread</h1>
        </div>
        <p className="text-sm text-muted-foreground">
          Uses your configured Super Agent defaults. A hidden thread starts only when you send.
        </p>
      </div>

      {actionError === null ? null : (
        <p
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {actionError}
        </p>
      )}
    </>
  );
}

/** Attach button, send hint, and Send; the hint explains what Send is waiting for. */
function ComposerFooter({
  hint,
  submitting,
  canSubmit,
  onFiles,
}: {
  hint: string;
  submitting: boolean;
  canSubmit: boolean;
  onFiles: (files: readonly File[]) => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
      <div className="flex min-w-0 items-center gap-2">
        <AttachFilesButton disabled={submitting} onFiles={onFiles} />
        <p id={COMPOSER_HINT_ID} className="text-xs text-muted-foreground">
          {hint}
        </p>
      </div>
      <Button type="submit" size="sm" variant="default" disabled={!canSubmit}>
        <Icon name={SEND_ICON} className="size-3.5" />
        <span>{submitting ? "Starting…" : "Send"}</span>
      </Button>
    </div>
  );
}

/**
 * Textarea handlers that submit the form on the send shortcut. Kept apart from
 * the composer because an input method ends a composition with the same key
 * press: a chord that arrives during one, or just after, confirms a word and
 * must not send.
 */
function useSendShortcut(
  formRef: RefObject<HTMLFormElement | null>,
  canSend: boolean,
  addLine: (field: HTMLTextAreaElement) => void,
) {
  const usesPluginKeys = useAppWideSendKeys();
  const compositionEndAtRef = useRef(0);

  const onCompositionEnd = useCallback(() => {
    compositionEndAtRef.current = Date.now();
  }, []);

  const onKeyDown = useCallback(
    (event: TextareaKeyEvent) => {
      const action = ownComposerAction(event, usesPluginKeys);
      if (action === null) {
        return;
      }
      const recentlyComposed =
        Date.now() - compositionEndAtRef.current < IME_POST_COMPOSITION_GRACE_MS;
      if (event.nativeEvent.isComposing || recentlyComposed) {
        return;
      }
      event.preventDefault();
      if (action === "newline") {
        addLine(event.currentTarget);
      } else if (canSend) {
        formRef.current?.requestSubmit();
      }
    },
    [formRef, canSend, usesPluginKeys, addLine],
  );

  return { onCompositionEnd, onKeyDown, usesPluginKeys };
}

function useNewSessionForm() {
  const navigate = useBbNavigate();
  const { createSession } = useTicketActions();
  const [prompt, setPrompt] = useState("");
  const [voiceActive, setVoiceActive] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const attachments = useAttachmentUploads();
  const intake = useAttachmentIntake(formRef, attachments.addFiles, submitting);

  const canSubmit =
    !(submitting || voiceActive || attachments.uploading || attachments.failed) &&
    prompt.trim() !== "";
  const addLine = useCallback((field: HTMLTextAreaElement) => {
    field.setRangeText("\n", field.selectionStart, field.selectionEnd, "end");
    setPrompt(field.value);
  }, []);
  const sendKeys = useSendShortcut(formRef, canSubmit && !voiceActive, addLine);

  const handleSubmit = useCallback(
    async (event: FormSubmitEvent) => {
      event.preventDefault();
      if (!canSubmit) {
        return;
      }
      setSubmitting(true);
      const created = await createSession(prompt.trim(), attachments.ready);
      setSubmitting(false);
      if (created === null) {
        return;
      }
      setPrompt("");
      attachments.clear();
      navigate.toPluginPanel(INBOX_PANEL_PATH, {
        subPath: sessionSubPath(created.threadId),
        replace: true,
      });
    },
    [prompt, canSubmit, createSession, attachments, navigate],
  );

  return {
    formRef,
    prompt,
    setPrompt,
    voiceActive,
    setVoiceActive,
    submitting,
    canSubmit,
    attachments,
    intake,
    sendKeys,
    handleSubmit,
  };
}

function NewSessionComposer() {
  const actionError = useActionError();
  const form = useNewSessionForm();

  return (
    <div className="flex h-full flex-col justify-center overflow-y-auto p-4 md:p-6">
      <div className="flex w-full flex-col gap-4">
        <ComposerIntro actionError={actionError} />

        <form
          ref={form.formRef}
          onSubmit={form.handleSubmit}
          className={`flex flex-col gap-3 rounded-xl border bg-card p-3 shadow-sm focus-within:ring-1 focus-within:ring-ring ${
            form.intake.dragging ? "border-ring border-dashed" : "border-border"
          }`}
        >
          <label htmlFor={COMPOSER_TEXTAREA_ID} className="sr-only">
            Prompt for new Super Agent thread
          </label>
          <VoiceInputTextarea
            id={COMPOSER_TEXTAREA_ID}
            autoFocus={true}
            value={form.prompt}
            onValueChange={form.setPrompt}
            onVoiceInputActiveChange={form.setVoiceActive}
            onCompositionEnd={form.sendKeys.onCompositionEnd}
            onKeyDown={form.sendKeys.onKeyDown}
            onPaste={form.intake.onPaste}
            rows={COMPOSER_ROWS}
            maxLength={MAX_MESSAGE_LENGTH}
            disabled={form.submitting}
            aria-describedby={COMPOSER_HINT_ID}
            placeholder="Describe the task you want Super Agent to route…"
            className="min-h-24 w-full resize-none bg-transparent px-1 py-1 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none disabled:opacity-50"
          />
          <AttachmentList
            uploads={form.attachments.uploads}
            limitError={form.attachments.limitError}
            disabled={form.submitting}
            onRemove={form.attachments.remove}
          />
          <ComposerFooter
            hint={footerHint(
              form.voiceActive,
              form.attachments.uploading,
              form.attachments.failed,
              form.sendKeys.usesPluginKeys,
            )}
            submitting={form.submitting}
            canSubmit={form.canSubmit}
            onFiles={form.attachments.addFiles}
          />
        </form>
      </div>
    </div>
  );
}

export { NewSessionComposer };
