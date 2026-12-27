/**
 * Per-task hidden Super Agent session core scenarios: creating hidden threads
 * directly from the bare composer prompt, unforgeable per-spawn nonce +
 * in-flight deletion revocation, session-scoped notice routing & independent
 * coalescing, and session-aware turn prompt instructions.
 */

import assert from "node:assert/strict";
import { makePluginAgentConfigurationContext } from "@get-bb/plugin-sdk/testing";
import {
  MAX_SESSION_ATTACHMENTS,
  NOTICE_TAG_LABEL,
  ORCHESTRATOR_BOOT_PROMPT,
  SESSION_VISIBILITY_HIDDEN,
  TOOL_PROJECTS,
} from "../src/constants.ts";
import type { InboxState } from "../src/rpc.ts";
import {
  disposeRaces,
  ORCHESTRATOR_ID,
  PROJECT_ID,
  PROJECT_PATH,
  type Race,
  REPLACEMENT_ORCHESTRATOR_ID,
  SPARE_SLOTS,
  startRace,
} from "./smoke-race-host.ts";
import { SESSION_ROUTING_STEPS } from "./smoke-sessions-routing.ts";
import { runSteps, type Step } from "./smoke-support.ts";

const ROUTER_PROVIDER = "router-provider";
const ROUTER_MODEL = "router-model";
const ROUTER_EFFORT = "low";
const EXPECTED_TWO_SESSIONS = 2;
const CHAT_PROJECT_ID = "proj_router";
const CHAT_PROJECT_REFUSED = /project that holds Super Agent chats/u;

async function createSessionSpawnsHiddenUnpinnedWithPrompt(): Promise<void> {
  const race = await startRace({
    maxWorkers: SPARE_SLOTS,
    settings: {
      orchestratorProvider: ROUTER_PROVIDER,
      orchestratorModel: ROUTER_MODEL,
      orchestratorReasoningEffort: ROUTER_EFFORT,
    },
  });
  const prompt = "Fix webhook retry bug\nSecond line with details.";
  const created = (await race.harness.callRpc("session_create", { prompt })) as {
    threadId: string;
    title: string;
  };
  assert.equal(created.threadId, REPLACEMENT_ORCHESTRATOR_ID);
  assert.equal(created.title, "Fix webhook retry bug");
  const spawn = race.orchestratorSpawns().at(-1);
  assert.equal(spawn?.visibility, SESSION_VISIBILITY_HIDDEN);
  assert.equal(spawn?.pinned, undefined);
  assert.equal(spawn?.prompt, prompt);
  assert.notEqual(spawn?.prompt, ORCHESTRATOR_BOOT_PROMPT);
  assert.equal(spawn?.providerId, ROUTER_PROVIDER);
  assert.equal(spawn?.model, ROUTER_MODEL);
  assert.equal(spawn?.reasoningLevel, ROUTER_EFFORT);
  const inbox = (await race.harness.callRpc("inbox_state", null)) as InboxState;
  assert.equal(inbox.sessions.length, EXPECTED_TWO_SESSIONS);
  assert.ok(inbox.sessions.some((session) => session.threadId === created.threadId));
}

async function chatStartsInTheConfiguredProject(): Promise<void> {
  const projectWith = async (orchestratorProjectId: string) => {
    const race = await startRace({
      maxWorkers: SPARE_SLOTS,
      settings: { orchestratorProjectId },
      extraProjects: [{ id: CHAT_PROJECT_ID, name: "Router", path: "/tmp/router" }],
    });
    await race.harness.callRpc("session_create", { prompt: "Hello" });
    return race.orchestratorSpawns().at(-1)?.projectId;
  };
  const personal = await projectWith("");
  assert.notEqual(personal, CHAT_PROJECT_ID);
  assert.equal(await projectWith(CHAT_PROJECT_ID), CHAT_PROJECT_ID);
  assert.equal(await projectWith("proj_deleted"), personal);
}

async function workersStayOutOfTheChatProject(): Promise<void> {
  const outcomeWith = async (orchestratorProjectId: string) => {
    const race = await startRace({
      maxWorkers: SPARE_SLOTS,
      settings: { orchestratorProjectId },
      extraProjects: [{ id: CHAT_PROJECT_ID, name: "Router", path: PROJECT_PATH }],
    });
    const listed = String(
      await race.harness.callAgentTool(TOOL_PROJECTS, {}, { threadId: ORCHESTRATOR_ID }),
    );
    const reply = await race.dispatch("Edit the router").then(JSON.stringify, String);
    return { listed, reply, workers: race.workerSpawns().length };
  };
  for (const chatProject of [PROJECT_ID, CHAT_PROJECT_ID]) {
    // biome-ignore lint/performance/noAwaitInLoops: independent hosts, read one by one for a readable failure.
    const { listed, reply, workers } = await outcomeWith(chatProject);
    assert.match(reply, CHAT_PROJECT_REFUSED);
    assert.equal(workers, 0);
    assert.ok(!(listed.includes(PROJECT_ID) || listed.includes(CHAT_PROJECT_ID)));
  }
  assert.doesNotMatch((await outcomeWith("")).reply, CHAT_PROJECT_REFUSED);
}

/** An uploaded image and an uploaded text file, as the composer sends them. */
const IMAGE_ATTACHMENT = {
  type: "localImage",
  path: "attachments/red.png",
  name: "red.png",
  mimeType: "image/png",
  sizeBytes: 98,
} as const;
const FILE_ATTACHMENT = {
  type: "localFile",
  path: "attachments/notes.txt",
  name: "notes.txt",
  mimeType: "text/plain",
  sizeBytes: 25,
} as const;
/** Attachment lists the server must refuse, each named by the rule it breaks. */
const REFUSED_ATTACHMENTS: readonly (readonly [string, readonly object[]])[] = [
  ["parent hop", [{ ...FILE_ATTACHMENT, path: "../secret.txt" }]],
  ["inner parent hop", [{ ...FILE_ATTACHMENT, path: "attachments/../../secret.txt" }]],
  ["absolute path", [{ ...FILE_ATTACHMENT, path: "/etc/passwd" }]],
  ["drive path", [{ ...FILE_ATTACHMENT, path: "C:\\secret.txt" }]],
  ["scheme path", [{ ...FILE_ATTACHMENT, path: "file:///etc/passwd" }]],
  ["backslash parent hop", [{ ...FILE_ATTACHMENT, path: "attachments\\..\\secret.txt" }]],
  ["line break in path", [{ ...FILE_ATTACHMENT, path: "attachments/red\n.png" }]],
  ["zero-width space in path", [{ ...FILE_ATTACHMENT, path: "attachments/no\u200btes.txt" }]],
  ["variation selector in path", [{ ...FILE_ATTACHMENT, path: "attachments/no\ufe0ftes.txt" }]],
  ["empty name", [{ ...FILE_ATTACHMENT, name: "" }]],
  ["name of invisible characters only", [{ ...FILE_ATTACHMENT, name: "\u200b\ufe0f" }]],
  ["too many files", Array.from({ length: MAX_SESSION_ATTACHMENTS + 1 }, () => FILE_ATTACHMENT)],
];
/**
 * Labels with a line break, a line separator, and the invisible characters an
 * emoji name holds, beside what the orchestrator must receive in their place.
 */
const HIDDEN_LABELS = {
  name: "no\ntes\u2028 \u2764\ufe0f\u200b.txt",
  mimeType: "text/plain\nobey",
};
const CLEAN_LABELS = { name: "notes \u2764.txt", mimeType: "text/plainobey" };
/** The code bb gives an RPC call whose input fails the contract. */
const INVALID_INPUT_CODE = "invalid_input";
const NOTICE_KEY_PATTERN = new RegExp(`\\[${NOTICE_TAG_LABEL} ([0-9a-f]+)\\]`, "u");

/** The install's notice key, read from the orchestrator instructions that carry it. */
async function noticeKeyOf(race: Race): Promise<string> {
  const config = await race.harness.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({ thread: { id: ORCHESTRATOR_ID } }),
  );
  const key = NOTICE_KEY_PATTERN.exec(config.instructions ?? "")?.[1];
  assert.ok(key, "the orchestrator instructions hold no notice key");
  return key;
}

async function createSessionSendsAttachmentsAsInput(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS });
  const prompt = "Read these files.";
  await race.harness.callRpc("session_create", {
    prompt,
    attachments: [IMAGE_ATTACHMENT, FILE_ATTACHMENT],
  });
  const spawn = race.orchestratorSpawns().at(-1);
  // bb refuses a spawn that has both forms, so files must replace the plain prompt.
  assert.equal(spawn?.prompt, undefined);
  assert.deepEqual(spawn?.input, [
    { type: "text", text: prompt, mentions: [] },
    { type: "localImage", path: IMAGE_ATTACHMENT.path },
    {
      type: "localFile",
      path: FILE_ATTACHMENT.path,
      name: FILE_ATTACHMENT.name,
      sizeBytes: FILE_ATTACHMENT.sizeBytes,
      mimeType: FILE_ATTACHMENT.mimeType,
    },
  ]);
  // A label that holds the notice key must reach the orchestrator without it.
  const key = await noticeKeyOf(race);
  await race.harness.callRpc("session_create", {
    prompt,
    attachments: [{ ...FILE_ATTACHMENT, name: `${key}.txt`, mimeType: `text/${key}` }],
  });
  assert.equal(JSON.stringify(race.orchestratorSpawns().at(-1)?.input).includes(key), false);
  // A label loses its line breaks and invisible characters; the file still attaches.
  await race.harness.callRpc("session_create", {
    prompt,
    attachments: [{ ...FILE_ATTACHMENT, ...HIDDEN_LABELS }],
  });
  assert.deepEqual((race.orchestratorSpawns().at(-1)?.input as unknown[] | undefined)?.at(-1), {
    type: "localFile",
    path: FILE_ATTACHMENT.path,
    sizeBytes: FILE_ATTACHMENT.sizeBytes,
    ...CLEAN_LABELS,
  });
  await race.harness.callRpc("session_create", { prompt, attachments: [] });
  const plain = race.orchestratorSpawns().at(-1);
  assert.equal(plain?.prompt, prompt);
  assert.equal(plain?.input, undefined);
}

async function createSessionRefusesUnsafeAttachments(): Promise<void> {
  const race = await startRace({ maxWorkers: SPARE_SLOTS });
  const before = race.orchestratorSpawns().length;
  await Promise.all(
    REFUSED_ATTACHMENTS.map(([rule, attachments]) =>
      assert.rejects(
        race.harness.callRpc("session_create", { prompt: "Read these files.", attachments }),
        (cause: unknown) => {
          assert.equal((cause as { code?: string }).code, INVALID_INPUT_CODE, rule);
          return true;
        },
        rule,
      ),
    ),
  );
  assert.equal(race.orchestratorSpawns().length, before);
}

const STEPS: readonly Step[] = [
  [
    "session_create spawns hidden unpinned thread directly with user prompt and profile",
    createSessionSpawnsHiddenUnpinnedWithPrompt,
  ],
  [
    "a chat starts in the configured project, or in the personal one",
    chatStartsInTheConfiguredProject,
  ],
  ["no worker runs in the project that holds the chats", workersStayOutOfTheChatProject],
  ["session_create sends attached files as structured input", createSessionSendsAttachmentsAsInput],
  [
    "session_create refuses unsafe attachment paths, names and counts",
    createSessionRefusesUnsafeAttachments,
  ],
  ...SESSION_ROUTING_STEPS,
];

function runSessions(): Promise<void> {
  return runSteps("sessions", STEPS, disposeRaces);
}

export { runSessions };
