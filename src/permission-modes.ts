/**
 * How a thread the plugin starts gets its permission mode. A mode setting
 * is a ceiling: the most access a new thread may have. Providers differ
 * in the modes they support, and bb refuses a thread whose provider lacks
 * the asked mode. The plugin then asks again with less access, never with
 * more, so one setting works across providers and no thread starts wider
 * than the user chose.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isRequestRefused, reasonOf } from "./bb-errors.ts";
import { withFields } from "./log.ts";
import { PERMISSION_MODES } from "./settings-constants.ts";
import { SupervisorError } from "./supervisor-error.ts";

/** A bb permission mode a thread can start in. */
type PermissionMode = (typeof PERMISSION_MODES)[number];

/**
 * The modes a thread may start in under a ceiling: the ceiling first, then
 * each narrower one. Never empty, so a start always has a mode to name.
 */
function modesWithin(ceiling: PermissionMode): [PermissionMode, ...PermissionMode[]] {
  return [ceiling, ...PERMISSION_MODES.slice(0, PERMISSION_MODES.indexOf(ceiling)).reverse()];
}

/**
 * A start failure that no narrower mode can end, in the user's words. It
 * must not name the mode setting: a change of that setting would not help.
 */
function startFailure(subject: string, cause: unknown): SupervisorError {
  return new SupervisorError(`Could not start ${subject}: ${reasonOf(cause)}`, { cause });
}

/** One thread start under a ceiling, and what a failure of it must say. */
interface ModeStart<T> {
  /** The widest mode the thread may start in. */
  ceiling: PermissionMode;
  /** The thread in the user's words, such as "the worker"; part of every failure. */
  subject: string;
  /** The setting that holds the ceiling, as the user reads it in bb. */
  settingLabel: string;
  /** Where each refusal that a narrower mode follows is recorded. */
  log: Pick<BbPluginApi["log"], "warn">;
  /** Who the thread is for, in the log line of a refusal. */
  fields: Record<string, unknown>;
  /** Asks bb for the thread in one mode. */
  start: (permissionMode: PermissionMode) => Promise<T>;
}

/**
 * Starts a thread in the widest mode bb accepts that is not wider than
 * the ceiling. Only a request that bb refused is asked again: such a
 * request leaves no thread behind, so a second one cannot make a second
 * thread. Any other failure ends the start at once. bb gives the same
 * code for every refused request, so a refusal for another reason is
 * asked again too; it then fails the same way in each mode, and the
 * error carries bb's reason.
 *
 * Every failure leaves as a `SupervisorError` that the user can read as
 * it is, so no caller words a start failure again. Only a refusal of
 * every mode names the setting: it is the one failure the setting can end.
 */
async function startWithin<T>({
  ceiling,
  subject,
  settingLabel,
  log,
  fields,
  start,
}: ModeStart<T>): Promise<T> {
  const [widest, ...narrower] = modesWithin(ceiling);
  let mode = widest;
  for (const next of narrower) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: each mode is asked for only after bb refused the one before it.
      return await start(mode);
    } catch (cause) {
      if (!isRequestRefused(cause)) {
        throw startFailure(subject, cause);
      }
      log.warn(
        withFields("permission mode refused; trying a narrower mode", {
          ...fields,
          refused: mode,
          next,
          cause: String(cause),
        }),
      );
      mode = next;
    }
  }
  try {
    return await start(mode);
  } catch (cause) {
    if (!isRequestRefused(cause)) {
      throw startFailure(subject, cause);
    }
    throw new SupervisorError(
      `bb refused to start ${subject} in every permission mode up to "${ceiling}" (plugin setting "${settingLabel}"): ${reasonOf(cause)}`,
      { cause },
    );
  }
}

export { type PermissionMode, startWithin };
