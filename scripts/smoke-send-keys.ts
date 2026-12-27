/** What Enter does in the plugin's own composer, with its send keys on and off. */
import assert from "node:assert/strict";
import { ownComposerAction } from "../lib/composer-keys.ts";
import { runSteps, type Step } from "./smoke-support.ts";

const PLAIN = {
  key: "Enter",
  code: "Enter",
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
};
const COMMAND = { ...PLAIN, metaKey: true };
const CONTROL = { ...PLAIN, ctrlKey: true };
const SHIFT = { ...PLAIN, shiftKey: true };
const LETTER = { ...PLAIN, key: "a", code: "KeyA" };

function enterFollowsTheSetting(): Promise<void> {
  const actions = (usesPluginKeys: boolean) =>
    [PLAIN, COMMAND, CONTROL, SHIFT, LETTER].map((press) =>
      ownComposerAction(press, usesPluginKeys),
    );
  assert.deepEqual(actions(true), [null, "send", "send", null, null]);
  assert.deepEqual(actions(false), ["send", "newline", "newline", null, null]);
  return Promise.resolve();
}

const STEPS: readonly Step[] = [["Enter follows the setting", enterFollowsTheSetting]];

function runSendKeys(): Promise<void> {
  return runSteps("send keys", STEPS, async () => undefined);
}

export { runSendKeys };
