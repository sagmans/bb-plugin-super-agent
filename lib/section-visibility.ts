/**
 * Whether the sidebar section shows when bb loads. bb keeps a footer
 * section open only until the next load, so without this the Super
 * Agent's place in the sidebar would be gone after each reload. The
 * section therefore opens at load, unless the user hid it with its own
 * button. The choice stays on this device, as bb's own sidebar layout
 * does; it is a view preference, not plugin state.
 *
 * Only the section's two buttons change the choice. When the section
 * appears is no sign of what the user wants: bb opens it for a failure
 * too, and mounts it again when the connection drops (seen in real bb).
 */

import { SECTION_HIDDEN_STORAGE_KEY, SECTION_HIDDEN_VALUE } from "../src/constants.ts";

/**
 * A browser can refuse storage (private mode, a full quota, a policy).
 * The preference is then only lost, and the section shows at load, which
 * is the default; no user action fails. So the refusal ends here.
 */
function withStorage<Result>(use: (storage: Storage) => Result, fallback: Result): Result {
  try {
    return use(globalThis.localStorage);
  } catch {
    return fallback;
  }
}

/** True when the user hid the section and did not ask for it back. */
function isSectionHidden(): boolean {
  return withStorage(
    (storage) => storage.getItem(SECTION_HIDDEN_STORAGE_KEY) === SECTION_HIDDEN_VALUE,
    false,
  );
}

/** The Hide button: the section stays closed at the next loads too. */
function rememberSectionHidden(): void {
  withStorage((storage) => storage.setItem(SECTION_HIDDEN_STORAGE_KEY, SECTION_HIDDEN_VALUE), null);
}

/** The Open-at-start button: the section opens at each load again. */
function forgetSectionHidden(): void {
  withStorage((storage) => storage.removeItem(SECTION_HIDDEN_STORAGE_KEY), null);
}

export { forgetSectionHidden, isSectionHidden, rememberSectionHidden };
