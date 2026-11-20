/**
 * The "New Super Agent thread" palette command and keyboard shortcut.
 *
 * bb can put a plugin button beside its own New thread button only through
 * the exclusive sidebar-navigation slot, which would replace bb's Rail. A
 * command keeps bb's navigation intact while still giving one keystroke to
 * the bare Super Agent composer. Command `run` receives no navigator, so the
 * always-mounted `NavigatorBridge` overlay hands bb's router to this module.
 */

import {
  type BbNavigate,
  type PluginCommandRegistration,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useEffect } from "react";
import { INBOX_PANEL_PATH } from "../src/constants.ts";
import { SUBPATH_NEW } from "./session-routes.ts";

const NEW_THREAD_COMMAND_ID = "new-super-agent-thread";
const NEW_THREAD_COMMAND_TITLE = "New Super Agent thread";
/** Mod+Alt+N: beside bb's own new-thread binding; users can rebind it in bb's keyboard settings. */
const NEW_THREAD_SHORTCUT = { key: "n", mod: true, alt: true } as const;
const NAVIGATOR_BRIDGE_OVERLAY_ID = "navigator-bridge";

/** bb's router as last published by the mounted bridge; null before the app shell mounts. */
let navigator: BbNavigate | null = null;

/** Renders nothing; publishes bb's router so the command can navigate outside React. */
function NavigatorBridge(): null {
  const navigate = useBbNavigate();
  useEffect(() => {
    navigator = navigate;
    return () => {
      if (navigator === navigate) {
        navigator = null;
      }
    };
  }, [navigate]);
  return null;
}

/** The command registration; hidden until the bridge has a router to use. */
const newThreadCommand: PluginCommandRegistration = {
  id: NEW_THREAD_COMMAND_ID,
  title: NEW_THREAD_COMMAND_TITLE,
  defaultShortcut: NEW_THREAD_SHORTCUT,
  isAvailable: () => navigator !== null,
  run: () => {
    navigator?.toPluginPanel(INBOX_PANEL_PATH, { subPath: SUBPATH_NEW });
  },
};

export { NAVIGATOR_BRIDGE_OVERLAY_ID, NavigatorBridge, newThreadCommand };
