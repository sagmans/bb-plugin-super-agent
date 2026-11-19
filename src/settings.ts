/**
 * The plugin's settings and how their raw values become safe ones. A
 * setting is input from outside the plugin: bb stores what the user or a
 * CLI call wrote, so every reader takes its value through a function here
 * and never trusts the stored one.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  DEFAULT_MAX_WORKERS,
  DEFAULT_ORCHESTRATOR_PERMISSION_MODE,
  DEFAULT_PROJECT_ROOT_DIRNAME,
  DEFAULT_WORKER_PERMISSION_MODE,
  MAX_MAX_WORKERS,
  MIN_MAX_WORKERS,
  ORCHESTRATOR_MODE_SETTING_LABEL,
  PERMISSION_MODES,
  WORKER_MODE_SETTING_LABEL,
} from "./constants.ts";
import type { PermissionMode } from "./permission-modes.ts";

/** Kept apart from the plugin entry, so that file stays a readable wiring list. */
function defineSettings(bb: BbPluginApi) {
  return bb.settings.define({
    maxConcurrentWorkers: {
      type: "number",
      label: "Concurrent workers",
      description: `How many worker threads may run a turn at once (${MIN_MAX_WORKERS}–${MAX_MAX_WORKERS}). Extra tickets wait in a queue.`,
      default: DEFAULT_MAX_WORKERS,
    },
    workerPermissionMode: {
      type: "select",
      label: WORKER_MODE_SETTING_LABEL,
      description:
        "The most access a new worker thread may start with. A provider that lacks this bb permission mode gets the next narrower one it supports, never a wider one. With none, the ticket fails with bb's reason.",
      options: [...PERMISSION_MODES],
      default: DEFAULT_WORKER_PERMISSION_MODE,
    },
    orchestratorPermissionMode: {
      type: "select",
      label: ORCHESTRATOR_MODE_SETTING_LABEL,
      description:
        "The most access a new Super Agent chat may start with, by the same rule as for workers. It does not change a chat that already exists; change that one in its own thread.",
      options: [...PERMISSION_MODES],
      default: DEFAULT_ORCHESTRATOR_PERMISSION_MODE,
    },
    newProjectRoot: {
      type: "string",
      label: "Folder for new projects",
      description: `Absolute path that holds projects the Super Agent creates. Empty means ~/${DEFAULT_PROJECT_ROOT_DIRNAME}.`,
      default: "",
    },
    newProjectHostId: {
      type: "string",
      label: "Host for new projects",
      description:
        "bb host id to register new projects on. It must be the bb server's own machine. Empty means bb finds the server's machine itself.",
      default: "",
    },
    linearTracking: {
      type: "boolean",
      label: "Track tickets in Linear",
      description:
        "Workers find or create a Linear issue for their ticket, keep it current, and report its identifier. The worker's harness must have Linear tools. Off: workers get no Linear rules and no issue is recorded.",
      default: false,
    },
  });
}

/** The settings as bb stores them: values that the user or a CLI call wrote. */
type StoredSettings = Awaited<ReturnType<ReturnType<typeof defineSettings>["get"]>>;

/** Clamps the worker limit; a non-number falls back to the default so the queue can never stall. */
function workerLimit(configured: number): number {
  if (!Number.isFinite(configured)) {
    return DEFAULT_MAX_WORKERS;
  }
  return Math.min(MAX_MAX_WORKERS, Math.max(MIN_MAX_WORKERS, Math.floor(configured)));
}

/**
 * The mode a stored setting names, or `fallback` for any value that is
 * not one of bb's modes. The fallback is the setting's own default, never
 * a wider mode, so a damaged value cannot give a thread more access.
 */
function permissionModeOf(configured: unknown, fallback: PermissionMode): PermissionMode {
  return PERMISSION_MODES.find((mode) => mode === configured) ?? fallback;
}

/** The worker ceiling a stored value names; see `permissionModeOf`. */
const workerModeOf = (configured: unknown) =>
  permissionModeOf(configured, DEFAULT_WORKER_PERMISSION_MODE);

/** The ceiling of a new Super Agent chat that a stored value names; see `permissionModeOf`. */
const orchestratorModeOf = (configured: unknown) =>
  permissionModeOf(configured, DEFAULT_ORCHESTRATOR_PERMISSION_MODE);

/**
 * The settings as the rest of the plugin reads them. Each reader asks for
 * the current stored value at every use, because bb does not reload a
 * plugin when its settings change (seen while dogfooding), and returns a
 * safe value for whatever is stored.
 */
function settingReaders(stored: () => StoredSettings) {
  return {
    maxWorkers: () => workerLimit(stored().maxConcurrentWorkers),
    workerPermissionMode: () => workerModeOf(stored().workerPermissionMode),
    orchestratorPermissionMode: () => orchestratorModeOf(stored().orchestratorPermissionMode),
    /** What the agent tools read; see `ToolSettings`. */
    tools: {
      newProjectSettings: () => ({
        root: stored().newProjectRoot,
        hostId: stored().newProjectHostId,
      }),
      // Only a stored `true` turns the tracking on; a damaged value leaves it off.
      linearTracking: () => stored().linearTracking === true,
    },
  };
}

export { defineSettings, permissionModeOf, settingReaders };
