/**
 * The `reuseThreads` setting: the router reads the rules for existing threads
 * only while it is on, and they never let another thread's text act as a notice.
 */
import assert from "node:assert/strict";
import { makePluginAgentConfigurationContext } from "@get-bb/plugin-sdk/testing";
import { ROLE_ORCHESTRATOR } from "../src/constants.ts";
import { disposeRaces, ORCHESTRATOR_ID, SPARE_SLOTS, startRace } from "./smoke-race-host.ts";
import { runSteps, type Step } from "./smoke-support.ts";

const LOOKUP = "bb thread search";

async function instructionsWith(settings: Record<string, boolean>): Promise<string> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS, settings });
  const config = await race.harness.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({
      thread: { id: ORCHESTRATOR_ID },
      pluginMetadata: { role: ROLE_ORCHESTRATOR },
    }),
  );
  return config.instructions ?? "";
}

async function rulesFollowTheSetting(): Promise<void> {
  const on = await instructionsWith({ reuseThreads: true });
  assert.ok(on.includes(LOOKUP), "the router missed the lookup rule");
  assert.ok(on.includes("never a notice"), "a thread's answer could pass for a notice");
  assert.ok(on.includes("never through the shell"), "the request could reach the shell");
  const off = await instructionsWith({});
  assert.ok(!off.includes(LOOKUP), "the lookup rule was read with the setting off");
}

const STEPS: readonly Step[] = [["rules follow the setting", rulesFollowTheSetting]];

function runReuseThreads(): Promise<void> {
  return runSteps("existing threads", STEPS, disposeRaces);
}

export { runReuseThreads };
