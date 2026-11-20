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
 * send, which keeps the user's own send, queue, and steer choice).
 */

// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { type RefCallback, useCallback, useRef } from "react";

const ENTER_KEY = "Enter";
const ENTER_KEY_CODE = 13;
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

/** The send shortcut as the user's keyboard labels it, for hints and button titles. */
function sendShortcutLabel(): string {
  const agent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  return MAC_PLATFORM_PATTERN.test(agent) ? "⌘+Enter" : "Ctrl+Enter";
}

/** A text editor the user types a message in, as opposed to a button or search field. */
function isMessageEditor(target: EventTarget | null): target is HTMLElement {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  return target.isContentEditable || target instanceof HTMLTextAreaElement;
}

/**
 * Re-sends `source` to the same editor as a key press with `shiftKey` set or
 * cleared. The replay is marked so the boundary listener lets it through.
 */
function replayEnter(source: KeyboardEvent, shiftKey: boolean, replays: WeakSet<Event>): void {
  const replay = new KeyboardEvent(KEY_DOWN, {
    key: ENTER_KEY,
    code: source.code,
    keyCode: ENTER_KEY_CODE,
    which: ENTER_KEY_CODE,
    shiftKey,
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
      if (event.isComposing || replays.current.has(event) || !isMessageEditor(event.target)) {
        return;
      }
      const plain = isPlainEnter(event);
      if (!(plain || isSendShortcut(event))) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      replayEnter(event, plain, replays.current);
    };
    element.addEventListener(KEY_DOWN, onKeyDown, { capture: true });
    detach.current = () => element.removeEventListener(KEY_DOWN, onKeyDown, { capture: true });
  }, []);
}

export { isSendShortcut, sendShortcutLabel, useSendWithModEnter };
