/**
 * Send-key policy for every Super Agent chat surface: Enter adds a newline,
 * Cmd+Enter or Ctrl+Enter sends on any platform (the hint names the one the
 * user's keyboard labels).
 *
 * The Super Agent prompt is often a multi-line brief, so a stray Enter must
 * never dispatch half a task. The plugin-owned new-thread textarea applies the
 * policy directly. bb's `ThreadChat` composer is host-owned and sends on Enter
 * with no setting to change that, so `useSendWithModEnter` re-maps the keys at
 * the chat's boundary before the host editor sees them: Enter becomes
 * Shift+Enter (the host's newline) and Cmd+Enter becomes Enter (the host's
 * send, which keeps the user's own send, queue, and steer choice). The host's
 * own Cmd+Enter action (the other of queue and steer) moves to Cmd+Shift+Enter,
 * so no host action loses its key.
 *
 * The re-map holds only while the host composer keeps these properties; check
 * them in a browser after each bb upgrade:
 * - it is a contenteditable editor that listens at or below the chat element;
 * - it acts on a script-made key press and reads the legacy key code;
 * - Enter sends, Shift+Enter adds a line, and Cmd/Ctrl+Enter is its second action;
 * - Alt+Enter sends too (re-mapped to a new line, as people expect of that chord).
 */

// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { type RefCallback, useCallback, useRef } from "react";

const ENTER_KEY = "Enter";
const ENTER_KEY_CODE = 13;
/** The key code a browser gives a key press that an input method is still handling. */
const IME_KEY_CODE = 229;
const MAC_PLATFORM_PATTERN = /Mac|iPhone|iPad/u;
const KEY_DOWN = "keydown";

/** The fields of a key press this policy reads; DOM and React events both have them. */
interface KeyPress {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}

/** Cmd+Enter or Ctrl+Enter alone, so the user may hold either on any platform. */
function isSendShortcut(event: KeyPress): boolean {
  return (
    event.key === ENTER_KEY && (event.metaKey || event.ctrlKey) && !(event.shiftKey || event.altKey)
  );
}

function isPlainEnter(event: KeyPress): boolean {
  return (
    event.key === ENTER_KEY && !(event.shiftKey || event.ctrlKey || event.metaKey || event.altKey)
  );
}

/** Enter with Alt and without Shift, whatever else is held. */
function isAltEnter(event: KeyPress): boolean {
  return event.key === ENTER_KEY && event.altKey && !event.shiftKey;
}

/** Cmd+Shift+Enter or Ctrl+Shift+Enter: the chord that stands in for the host's own Cmd+Enter. */
function isHostModifierShortcut(event: KeyPress): boolean {
  return (
    event.key === ENTER_KEY && (event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey
  );
}

/** The modifiers of the key press the host composer must see in place of the user's. */
type HostModifiers = Pick<KeyPress, "shiftKey" | "ctrlKey" | "metaKey">;

const HOST_NEWLINE: HostModifiers = { shiftKey: true, ctrlKey: false, metaKey: false };
const HOST_SEND: HostModifiers = { shiftKey: false, ctrlKey: false, metaKey: false };

/** What the host must see for a key press, or null when the press is not re-mapped. */
function hostModifiersFor(event: KeyPress): HostModifiers | null {
  // The host sends on Enter with Alt held too, so that press must also become a newline.
  if (isPlainEnter(event) || isAltEnter(event)) {
    return HOST_NEWLINE;
  }
  if (isSendShortcut(event)) {
    return HOST_SEND;
  }
  if (isHostModifierShortcut(event)) {
    return { shiftKey: false, ctrlKey: event.ctrlKey, metaKey: event.metaKey };
  }
  return null;
}

/** The send shortcut as the user's keyboard labels it, for hints and button titles. */
function sendShortcutLabel(): string {
  const agent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  return MAC_PLATFORM_PATTERN.test(agent) ? "⌘+Enter" : "Ctrl+Enter";
}

/**
 * The host's rich message editor. A plain text area inside the chat (the
 * editor of a queued or a sent message) is left alone: a script-made key
 * press adds no line there, so a re-map would make its Enter key dead.
 */
function isMessageEditor(target: EventTarget | null): target is HTMLElement {
  return target instanceof HTMLElement && target.isContentEditable;
}

/**
 * Re-sends `source` to the same editor as an Enter press with the given
 * modifiers. The replay is marked so the boundary listener lets it through.
 */
function replayEnter(
  source: KeyboardEvent,
  modifiers: HostModifiers,
  replays: WeakSet<Event>,
): void {
  const replay = new KeyboardEvent(KEY_DOWN, {
    key: ENTER_KEY,
    code: source.code,
    keyCode: ENTER_KEY_CODE,
    which: ENTER_KEY_CODE,
    ...modifiers,
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  replays.add(replay);
  source.target?.dispatchEvent(replay);
}

/**
 * A ref for the element around a host `ThreadChat` that applies the Super
 * Agent send keys to its composer. Listens in the capture phase so it runs
 * before the host editor; IME composition and the listener's own replays pass
 * through untouched.
 */
function useSendWithModEnter(): RefCallback<HTMLElement> {
  const replays = useRef(new WeakSet<Event>());
  const detach = useRef<(() => void) | null>(null);

  return useCallback((element: HTMLElement | null) => {
    detach.current?.();
    detach.current = null;
    if (element === null) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      // Some browsers end a composition before the Enter that confirmed it; the key code still tells.
      const composing = event.isComposing || event.keyCode === IME_KEY_CODE;
      if (composing || replays.current.has(event) || !isMessageEditor(event.target)) {
        return;
      }
      const modifiers = hostModifiersFor(event);
      if (modifiers === null) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      replayEnter(event, modifiers, replays.current);
    };
    element.addEventListener(KEY_DOWN, onKeyDown, { capture: true });
    detach.current = () => element.removeEventListener(KEY_DOWN, onKeyDown, { capture: true });
  }, []);
}

export { isSendShortcut, sendShortcutLabel, useSendWithModEnter };
