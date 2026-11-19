/**
 * The last action of the plugin UI that failed, shared by every surface.
 * A button in a thread header has no place to show why its call was
 * refused, so it reports here, and the sidebar section shows the text.
 * A module-level store, because the header buttons and the section mount
 * in different parts of bb and share no React parent.
 */

// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useSyncExternalStore } from "react";

type Listener = () => void;

const listeners = new Set<Listener>();
let current: string | null = null;

function publish(message: string | null): void {
  current = message;
  for (const listener of listeners) {
    listener();
  }
}

/** Calls `listener` on every change; returns the function that stops it. */
function subscribeActionError(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** One readable line for any rejected call, so every failure reaches the user the same way. */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

const currentActionError = () => current;

/** The text of the last failed action, or null after a later success. */
function useActionError(): string | null {
  return useSyncExternalStore(subscribeActionError, currentActionError);
}

const reportActionError = (message: string) => publish(message);

/** A later success makes the old failure stale; nobody should read it as current. */
const clearActionError = () => publish(null);

export {
  clearActionError,
  currentActionError,
  messageOf,
  reportActionError,
  subscribeActionError,
  useActionError,
};
