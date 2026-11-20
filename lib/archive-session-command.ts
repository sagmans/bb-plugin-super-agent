/**
 * The "Archive Super Agent thread" palette command and its Mod+Shift+A
 * default shortcut.
 *
 * bb's own `thread.archive` shortcut lives only in bb's native thread view,
 * and the Super Agent chat page renders through the SDK's `ThreadChat`, so
 * that shortcut never reaches a Super Agent session. Command `run` gets no
 * plugin page or route, so each mounted `SessionChatView` registers itself
 * here through `useArchiveShortcutTarget`, and the command picks the chat the
 * user is working in:
 * - focus or the last click inside a chat picks that chat;
 * - no interaction yet, or a last click on a Super Agent surface that opens
 *   chats (sidebar, inbox, new-thread composer), picks the only chat on screen;
 * - anything else (another pane, a dialog, two chats and no clear choice)
 *   picks nothing, so the command never archives a session the user is not
 *   looking at. bb's palette is the one overlay that does not count, because
 *   it lists this command and hands focus back before running it.
 * A click is classified when it happens: the button clicked often unmounts
 * right after, and a detached node no longer says which pane it was in.
 */

import type { PluginCommandRegistration } from "@get-bb/plugin-sdk/app";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { type RefObject, useEffect, useRef } from "react";

const ARCHIVE_SESSION_COMMAND_ID = "archive-super-agent-thread";
const ARCHIVE_SESSION_COMMAND_TITLE = "Archive Super Agent thread";
/** Mod+Shift+A: free in bb's defaults; users can rebind or disable it in bb's keyboard settings. */
const ARCHIVE_SESSION_SHORTCUT = { key: "a", mod: true, shift: true } as const;
/** Interactions that move the user's attention to a pane. */
const INTERACTION_EVENTS = ["focusin", "pointerdown"] as const;
/** bb's command palette; focus inside it is not a pane choice. */
const PALETTE_SELECTOR = '[data-testid="command-palette"]';
/** Marks a Super Agent surface where a click opens a chat rather than leaving it. */
const OPENER_ATTRIBUTE = "data-super-agent-opener";
const OPENER_MARKER_PROPS = { [OPENER_ATTRIBUTE]: "" } as const;
const OPENER_SELECTOR = `[${OPENER_ATTRIBUTE}]`;

/** What a mounted session view lends the command, read at command time. */
interface ArchiveTarget {
  elementRef: RefObject<HTMLElement | null>;
  latest: RefObject<{ canArchive: boolean; archive: () => void }>;
}

/** Where an interaction landed: in one chat, on a chat opener, or anywhere else. */
type Zone = ArchiveTarget | "opener" | "other";

const targets = new Set<ArchiveTarget>();
/** Zone of the most recent focus or pointer event outside the palette; null before any. */
let lastZone: Zone | null = null;

function isInPalette(node: EventTarget | null): boolean {
  return node instanceof Element && node.closest(PALETTE_SELECTOR) !== null;
}

function zoneOf(node: Node): Zone {
  for (const target of targets) {
    if (target.elementRef.current?.contains(node)) {
      return target;
    }
  }
  return node instanceof Element && node.closest(OPENER_SELECTOR) !== null ? "opener" : "other";
}

function rememberInteraction(event: Event): void {
  if (event.target instanceof Node && !isInPalette(event.target)) {
    lastZone = zoneOf(event.target);
  }
}

function startListening(): void {
  for (const type of INTERACTION_EVENTS) {
    document.addEventListener(type, rememberInteraction, true);
  }
}

function stopListening(): void {
  for (const type of INTERACTION_EVENTS) {
    document.removeEventListener(type, rememberInteraction, true);
  }
  lastZone = null;
}

/** Where the user's attention is: the element holding keyboard focus, else the last interaction. */
function attentionZone(): Zone | null {
  const active = document.activeElement;
  if (active !== null && active !== document.body && !isInPalette(active)) {
    return zoneOf(active);
  }
  return lastZone;
}

/** The chat the command acts on, by the rules in the module comment. */
function focusedTarget(): ArchiveTarget | null {
  const zone = attentionZone();
  if (zone === "other") {
    return null;
  }
  if (zone !== null && zone !== "opener") {
    return zone.elementRef.current === null ? null : zone;
  }
  const onScreen = [...targets].filter((target) => target.elementRef.current !== null);
  return onScreen.length === 1 ? (onScreen[0] ?? null) : null;
}

/**
 * Registers a session view as an archive target for its lifetime. The
 * returned ref goes on the view's root element; `canArchive` and `archive`
 * are read when the command runs, so they may change on every render.
 */
function useArchiveShortcutTarget(
  canArchive: boolean,
  archive: () => void,
): RefObject<HTMLDivElement | null> {
  const elementRef = useRef<HTMLDivElement | null>(null);
  const latest = useRef({ canArchive, archive });
  latest.current = { canArchive, archive };

  useEffect(() => {
    const target: ArchiveTarget = { elementRef, latest };
    if (targets.size === 0) {
      startListening();
    }
    targets.add(target);
    return () => {
      targets.delete(target);
      if (targets.size === 0) {
        stopListening();
      }
    };
  }, []);

  return elementRef;
}

function archivableTarget(): ArchiveTarget | null {
  const target = focusedTarget();
  return target?.latest.current.canArchive === true ? target : null;
}

/** The command registration; listed only while the chat it would act on can be archived. */
const archiveSessionCommand: PluginCommandRegistration = {
  id: ARCHIVE_SESSION_COMMAND_ID,
  title: ARCHIVE_SESSION_COMMAND_TITLE,
  defaultShortcut: ARCHIVE_SESSION_SHORTCUT,
  isAvailable: () => archivableTarget() !== null,
  run: () => {
    archivableTarget()?.latest.current.archive();
  },
};

export { archiveSessionCommand, OPENER_MARKER_PROPS, useArchiveShortcutTarget };
