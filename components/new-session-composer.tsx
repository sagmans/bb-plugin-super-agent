/**
 * Bare draft composer for starting a new hidden Super Agent thread (`subPath === "new"`).
 *
 * Intentionally omits provider, model, reasoning-effort, and project pickers so
 * dispatching a task stays friction-free and always honors the configured Super
 * Agent defaults. No thread exists until the user explicitly sends.
 */

import {
  useBbNavigate,
  experimental_VoiceInputTextarea as VoiceInputTextarea,
} from "@get-bb/plugin-sdk/app";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { type KeyboardEvent, type SubmitEvent, useCallback, useRef, useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { Icon } from "@/components/ui/icon.tsx";
import { useActionError } from "@/lib/action-errors.ts";
import { sessionSubPath } from "@/lib/session-routes.ts";
import { useTicketActions } from "@/lib/tickets.ts";
import { INBOX_PANEL_PATH, MAX_MESSAGE_LENGTH, SIDEBAR_SECTION_ICON } from "../src/constants.ts";

const COMPOSER_TEXTAREA_ID = "super-agent-new-session-prompt";
const COMPOSER_HINT_ID = "super-agent-new-session-hint";
const COMPOSER_ROWS = 4;
const IME_POST_COMPOSITION_GRACE_MS = 50;
const SEND_ICON = "Send";

type FormSubmitEvent = SubmitEvent<HTMLFormElement>;
type TextareaKeyEvent = KeyboardEvent<HTMLTextAreaElement>;

function isPlainEnter(event: TextareaKeyEvent): boolean {
  return (
    event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey
  );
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

/** Send hint and button; the hint changes while voice input is listening. */
function ComposerFooter({
  voiceActive,
  submitting,
  canSubmit,
}: {
  voiceActive: boolean;
  submitting: boolean;
  canSubmit: boolean;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
      <p id={COMPOSER_HINT_ID} className="text-xs text-muted-foreground">
        {voiceActive ? "Listening for voice input…" : "Enter to send · Shift+Enter for newline"}
      </p>
      <Button type="submit" size="sm" variant="default" disabled={!canSubmit}>
        <Icon name={SEND_ICON} className="size-3.5" />
        <span>{submitting ? "Starting…" : "Send"}</span>
      </Button>
    </div>
  );
}

function NewSessionComposer() {
  const navigate = useBbNavigate();
  const { createSession } = useTicketActions();
  const actionError = useActionError();
  const [prompt, setPrompt] = useState("");
  const [voiceActive, setVoiceActive] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const compositionEndAtRef = useRef(0);

  const canSubmit = !(submitting || voiceActive) && prompt.trim() !== "";

  const handleCompositionEnd = useCallback(() => {
    compositionEndAtRef.current = Date.now();
  }, []);

  const handleKeyDown = useCallback(
    (event: TextareaKeyEvent) => {
      if (!isPlainEnter(event)) {
        return;
      }
      const recentlyComposed =
        Date.now() - compositionEndAtRef.current < IME_POST_COMPOSITION_GRACE_MS;
      if (event.nativeEvent.isComposing || recentlyComposed || voiceActive) {
        return;
      }
      event.preventDefault();
      if (canSubmit) {
        formRef.current?.requestSubmit();
      }
    },
    [voiceActive, canSubmit],
  );

  const handleSubmit = useCallback(
    async (event: FormSubmitEvent) => {
      event.preventDefault();
      const text = prompt.trim();
      if (text === "" || submitting || voiceActive) {
        return;
      }
      setSubmitting(true);
      const created = await createSession(text);
      setSubmitting(false);
      if (created === null) {
        return;
      }
      setPrompt("");
      navigate.toPluginPanel(INBOX_PANEL_PATH, {
        subPath: sessionSubPath(created.threadId),
        replace: true,
      });
    },
    [prompt, submitting, voiceActive, createSession, navigate],
  );

  return (
    <div className="flex h-full flex-col items-center justify-center overflow-y-auto p-4 md:p-6">
      <div className="flex w-full max-w-2xl flex-col gap-4">
        <ComposerIntro actionError={actionError} />

        <form
          ref={formRef}
          onSubmit={handleSubmit}
          className="flex flex-col gap-3 rounded-xl border border-border bg-card p-3 shadow-sm focus-within:ring-1 focus-within:ring-ring"
        >
          <label htmlFor={COMPOSER_TEXTAREA_ID} className="sr-only">
            Prompt for new Super Agent thread
          </label>
          <VoiceInputTextarea
            id={COMPOSER_TEXTAREA_ID}
            autoFocus={true}
            value={prompt}
            onValueChange={setPrompt}
            onVoiceInputActiveChange={setVoiceActive}
            onCompositionEnd={handleCompositionEnd}
            onKeyDown={handleKeyDown}
            rows={COMPOSER_ROWS}
            maxLength={MAX_MESSAGE_LENGTH}
            disabled={submitting}
            aria-describedby={COMPOSER_HINT_ID}
            placeholder="Describe the task you want Super Agent to route…"
            className="min-h-24 w-full resize-none bg-transparent px-1 py-1 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none disabled:opacity-50"
          />
          <ComposerFooter voiceActive={voiceActive} submitting={submitting} canSubmit={canSubmit} />
        </form>
      </div>
    </div>
  );
}

export { NewSessionComposer };
