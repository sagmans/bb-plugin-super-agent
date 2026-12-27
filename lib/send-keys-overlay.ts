import { useSettings } from "@get-bb/plugin-sdk/app";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useEffect } from "react";
import { installSendKeys } from "@/lib/composer-keys.ts";

const SEND_KEYS_OVERLAY_ID = "send-keys";

/** Whether the plugin's send keys apply; off until the settings are read. */
function useAppWideSendKeys(): boolean {
  const { values, isLoading } = useSettings();
  return !isLoading && values?.["appWideSendKeys"] !== false;
}

/** Holds the app-wide send keys for as long as the `appWideSendKeys` setting is on. Renders nothing. */
function SendKeysOverlay(): null {
  const isOn = useAppWideSendKeys();
  useEffect(() => (isOn ? installSendKeys(document) : undefined), [isOn]);
  return null;
}

export { SEND_KEYS_OVERLAY_ID, SendKeysOverlay, useAppWideSendKeys };
