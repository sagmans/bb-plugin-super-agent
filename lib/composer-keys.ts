/**
 * Send-key policy for every composer in bb: Enter adds a newline, and
 * Cmd+Enter, Ctrl+Enter, Cmd+S or Ctrl+S sends on any platform (the hint names
 * the one the user's keyboard labels).
 *
 * Prompts are often multi-line briefs, so a stray Enter must never dispatch
 * half a task. The plugin-owned new-thread textarea applies the policy
 * directly. bb's composer is host-owned and sends on Enter with no setting to
 * change that, so `installSendKeys` re-maps the keys app-wide, from a content
 * script, before the host editor sees them: Enter becomes
 * Shift+Enter (the host's newline) and Cmd+Enter or Cmd+S becomes Enter (the host's
 * send, which keeps the user's own send, queue, and steer choice). The host's
 * own Cmd+Enter action (the other of queue and steer) moves to Cmd+Alt+Enter.
 * Cmd+Shift+Enter stays bb's (it opens a terminal), so no app shortcut is
 * taken from a focused composer.
 *
 * The re-map holds only while the host composer keeps these properties; check
 * them in a browser after each bb upgrade:
 * - it is a contenteditable editor inside a `data-promptbox` form, marked
 *   `enterkeyhint="send"` where Enter sends;
 * - it acts on a script-made key press and reads the legacy key code;
 * - Enter sends, Shift+Enter adds a line, and Cmd/Ctrl+Enter is its second action;
 * - Alt+Enter sends too (re-mapped to a new line, as people expect of that chord);
 * - bb binds no app shortcut to Cmd/Ctrl+Alt+Enter.
 */

const ENTER_KEY = "Enter";
const ENTER_KEY_CODE = 13;
/** The physical key a replay names, since a Cmd+S press is replayed as Enter too. */
const ENTER_CODE = "Enter";
/** The key code a browser gives a key press that an input method is still handling. */
const IME_KEY_CODE = 229;
const MAC_PLATFORM_PATTERN = /Mac|iPhone|iPad/u;
const KEY_DOWN = "keydown";
/** bb's composer editor: inside the prompt box form, with Enter hinted as send (desktop pointers). */
// biome-ignore lint/security/noSecrets: a CSS selector for bb's composer, not a credential.
const COMPOSER_EDITOR_SELECTOR = '[data-promptbox] [enterkeyhint="send"]';
/** The letter of the save chord, which sends too: hands used to saving a document reach for it. */
const SAVE_KEY = "s";
/** The save chord's physical key, for layouts whose S key types another script's letter. */
const SAVE_KEY_CODE = "KeyS";
/** A letter of the Latin script; any other letter on the S key still means the save chord. */
const LATIN_LETTER_PATTERN = /^[a-z]$/iu;

/** The fields of a key press this policy reads; DOM and React events both have them. */
interface KeyPress {
  key: string;
  code: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}

/** Cmd or Ctrl alone held, so the user may hold either on any platform. */
function hasSendModifierOnly(event: KeyPress): boolean {
  return (event.metaKey || event.ctrlKey) && !(event.shiftKey || event.altKey);
}

/**
 * The S of the save chord. Caps Lock gives "S"; a Cyrillic or Greek layout
 * gives its own letter, so the physical key decides there.
 */
function isSaveKey(event: KeyPress): boolean {
  const key = event.key.toLowerCase();
  return key === SAVE_KEY || (event.code === SAVE_KEY_CODE && !LATIN_LETTER_PATTERN.test(key));
}

/** Cmd+Enter, Ctrl+Enter, Cmd+S or Ctrl+S. */
function isSendShortcut(event: KeyPress): boolean {
  return hasSendModifierOnly(event) && (event.key === ENTER_KEY || isSaveKey(event));
}

function isPlainEnter(event: KeyPress): boolean {
  return (
    event.key === ENTER_KEY && !(event.shiftKey || event.ctrlKey || event.metaKey || event.altKey)
  );
}

/** Alt+Enter alone. */
function isAltEnter(event: KeyPress): boolean {
  return (
    event.key === ENTER_KEY && event.altKey && !(event.shiftKey || event.ctrlKey || event.metaKey)
  );
}

/** Cmd+Alt+Enter or Ctrl+Alt+Enter: the chord that stands in for the host's own Cmd+Enter. */
function isHostModifierShortcut(event: KeyPress): boolean {
  return (
    event.key === ENTER_KEY && (event.metaKey || event.ctrlKey) && event.altKey && !event.shiftKey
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

/** With the plugin's send keys off, its own composer follows bb: Enter sends, Enter with a modifier adds a line. */
type OwnComposerAction = "send" | "newline" | null;

/** What a key press does in the plugin's own composer; null leaves it to the text area. */
function ownComposerAction(event: KeyPress, usesPluginKeys: boolean): OwnComposerAction {
  if (usesPluginKeys) {
    return isSendShortcut(event) ? "send" : null;
  }
  if (isPlainEnter(event)) {
    return "send";
  }
  // Shift+Enter adds a line by itself; a text area ignores the other chords.
  return event.key === ENTER_KEY && !event.shiftKey ? "newline" : null;
}

/** The send shortcut as the user's keyboard labels it, for hints and button titles. */
function sendShortcutLabel(): string {
  const agent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  return MAC_PLATFORM_PATTERN.test(agent) ? "⌘+Enter" : "Ctrl+Enter";
}

/**
 * The rich editor of a bb composer (its prompt box form) where Enter sends.
 * Other editors in the app, such as code or task editors, keep their own
 * keys: a re-map there would turn Enter or the save chord into the wrong
 * action. A plain text area is left alone too: a script-made key press adds
 * no line there, so a re-map would make its Enter key dead. On a touch screen
 * the composer already adds a line on Enter and drops the send hint, so the
 * hint keeps the re-map off there.
 */
function isHostComposerEditor(target: EventTarget | null): target is HTMLElement {
  return (
    target instanceof HTMLElement &&
    target.isContentEditable &&
    target.matches(COMPOSER_EDITOR_SELECTOR)
  );
}

/**
 * Re-sends `source` to the same editor as an Enter press with the given
 * modifiers. The replay is script-made, so no listener re-maps it again.
 */
function replayEnter(source: KeyboardEvent, modifiers: HostModifiers): void {
  const replay = new KeyboardEvent(KEY_DOWN, {
    key: ENTER_KEY,
    code: ENTER_CODE,
    keyCode: ENTER_KEY_CODE,
    which: ENTER_KEY_CODE,
    ...modifiers,
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  source.target?.dispatchEvent(replay);
}

/**
 * Applies the send keys to every host composer in this window. Listens on the
 * document in the capture phase so it runs before any host editor. Only a
 * real key press is re-mapped: replays (this window's or a second mount's,
 * while bb swaps plugin generations) and IME composition pass through
 * untouched. Returns the cleanup for the content script that installs it.
 */
function installSendKeys(root: Document): () => void {
  const onKeyDown = (event: KeyboardEvent) => {
    // Some browsers end a composition before the Enter that confirmed it; the key code still tells.
    const composing = event.isComposing || event.keyCode === IME_KEY_CODE;
    if (!event.isTrusted || composing || !isHostComposerEditor(event.target)) {
      return;
    }
    const modifiers = hostModifiersFor(event);
    if (modifiers === null) {
      return;
    }
    event.preventDefault();
    // A second mount on the same document must not handle the press again.
    event.stopImmediatePropagation();
    replayEnter(event, modifiers);
  };
  root.addEventListener(KEY_DOWN, onKeyDown, { capture: true });
  return () => root.removeEventListener(KEY_DOWN, onKeyDown, { capture: true });
}

export { installSendKeys, ownComposerAction, sendShortcutLabel };
