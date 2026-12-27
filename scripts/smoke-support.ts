/**
 * Helpers shared by the smoke scenarios. Kept free of runtime SDK imports,
 * so the entry script can install the optional-peer shims before anything
 * loads the fake host.
 */

import process from "node:process";
import { ROLE_WORKER, TICKET_ID_PREFIX } from "../src/constants.ts";

/** The plugin id every fake host loads the plugin under. */
const PLUGIN_ID = "super-agent";
/** Ticket numbers start at 1 in a fresh store. */
const FIRST_TICKET_ID = `${TICKET_ID_PREFIX}1`;
const SECOND_TICKET_ID = `${TICKET_ID_PREFIX}2`;

/** Event-loop turns to wait for an async side effect before a step fails. */
const MAX_WAIT_TICKS = 200;

/** Tool results carry `isError` only on failure; the SDK type omits it. */
function isToolError(result: unknown): boolean {
  return (result as { isError?: boolean }).isError === true;
}

/** Results are a plain string or content parts; failures need the text either way. */
function textOf(result: unknown): string {
  if (typeof result === "string") {
    return result;
  }
  const parts = (result as { content?: readonly { text?: string }[] }).content ?? [];
  return parts.map((part) => part.text ?? "").join("\n");
}

const byName = (left: string, right: string) => left.localeCompare(right);

/** The workspace type bb lets a host environment use without naming a host. */
const HOSTLESS_WORKSPACE_TYPE = "personal";

/** JSON-compatible metadata object accepted by both spawn hooks and fake agent config contexts. */
type JsonMetadataValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonMetadataValue[]
  | { readonly [key: string]: JsonMetadataValue };
interface JsonMetadataObject {
  readonly [key: string]: JsonMetadataValue;
}

/** The spawn fields that tell the fake hosts which thread the plugin asked for. */
interface SpawnRole {
  pluginMetadata?: JsonMetadataObject;
}

/**
 * Whether a spawn asks for a worker. The role in the plugin metadata is
 * the only mark: a worker is a regular visible thread, like the
 * orchestrator.
 */
function isWorkerSpawn(args: SpawnRole): boolean {
  return args.pluginMetadata?.role === ROLE_WORKER;
}

/** What a worker runs on, as a spawn names it when the settings hold a profile. */
interface SpawnProfile {
  providerId?: string;
  model?: string;
  reasoningLevel?: string;
}

/** The spawn environment fields bb validates before it creates a thread. */
interface SpawnEnvironment {
  type?: string;
  hostId?: string;
  workspace?: { type?: string; path?: string | null };
}

/** A thread start as the fake hosts record it: the fields that the smoke steps read back. */
interface SpawnArgs extends SpawnRole, SpawnProfile {
  projectId?: string;
  environment?: SpawnEnvironment;
  visibility?: string;
  title?: string;
  prompt?: string;
  /** The structured first message, sent in place of `prompt` when files are attached. */
  input?: unknown;
  pinned?: boolean;
  permissionMode?: string;
}

/**
 * Copies bb's spawn rule that the SDK type does not express: its schema
 * marks `hostId` optional, but bb answers HTTP 400 when a host environment
 * leaves it out for any workspace except the personal one. Without this the
 * fake hosts accepted a spawn that real bb refused (ticket T-4).
 */
function checkSpawnEnvironment(environment: SpawnEnvironment | undefined): void {
  if (
    environment?.type === "host" &&
    environment.hostId === undefined &&
    environment.workspace?.type !== HOSTLESS_WORKSPACE_TYPE
  ) {
    throw new Error(
      `HTTP 400: hostId is required unless workspace.type is ${HOSTLESS_WORKSPACE_TYPE}`,
    );
  }
}

/**
 * Lets pending promises run until `check` holds. Races need a call to be
 * in flight before the competing call starts, and the fake host gives no
 * other hook to wait on.
 */
async function waitUntil(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let tick = 0; tick < MAX_WAIT_TICKS; tick += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: each check, and the turn after it, must finish before the next check, or the wait would let nothing run.
    if (await check()) {
      return;
    }
    await new Promise((resume) => {
      setImmediate(resume);
    });
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/**
 * Lets real time pass. Only for a step that proves a timeout: nothing
 * else in the fake host is driven by a clock.
 */
function pause(milliseconds: number): Promise<void> {
  return new Promise((resume) => {
    setTimeout(resume, milliseconds);
  });
}

/** A call that stays pending until the step lets it finish, to stage a race. */
function held<T>(): { promise: Promise<T>; finish: (value: T) => void } {
  let finish: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    finish = resolve;
  });
  return { promise, finish: (value) => finish(value) };
}

/** Named steps run in order; the name points at the broken stage on failure. */
type Step = [string, () => Promise<void>];

/**
 * Runs every step even after a failure, so one run shows all broken
 * guarantees at once, then fails closed if any step failed.
 */
async function runSteps(
  group: string,
  steps: readonly Step[],
  afterEach: () => Promise<void> = () => Promise.resolve(),
): Promise<void> {
  const failed: string[] = [];
  for (const [name, run] of steps) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: steps share state and must run in order.
      await run();
      process.stdout.write(`ok   ${group}: ${name}\n`);
    } catch (cause) {
      // The assertion carries the detail; the step name says where to look.
      process.stdout.write(`FAIL ${group}: ${name}\n     ${String(cause).split("\n")[0]}\n`);
      failed.push(name);
    } finally {
      // A failed assertion skips the step's own cleanup; this keeps fake
      // hosts from one step running into the next.
      await afterEach();
    }
  }
  if (failed.length > 0) {
    throw new Error(`${failed.length} ${group} step(s) failed: ${failed.join("; ")}`);
  }
}

export {
  byName,
  checkSpawnEnvironment,
  FIRST_TICKET_ID,
  held,
  isToolError,
  isWorkerSpawn,
  type JsonMetadataObject,
  PLUGIN_ID,
  pause,
  runSteps,
  SECOND_TICKET_ID,
  type SpawnArgs,
  type SpawnEnvironment,
  type SpawnProfile,
  type SpawnRole,
  type Step,
  textOf,
  waitUntil,
};
