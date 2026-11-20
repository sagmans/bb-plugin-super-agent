/**
 * The parameter schema a tool shows to the model, kept apart from the schema
 * that validates the call.
 *
 * Some harnesses give the model a tool directly only when its description and
 * schema are small. They leave a larger tool for on-demand loading, and that
 * path can fail for a server the harness did not configure itself; the model
 * then cannot call the tool at all. Validation keywords make up most of a
 * schema's size and tell the model little, so the advertised schema leaves
 * them out. Every call still passes the registered zod schema, which keeps
 * each limit and answers a bad value with its own message.
 *
 * Used by `tool-guard.ts` and `tools.ts`, which hand the result to
 * `bb.agents.configure` as a per-tool schema override.
 */

import { z } from "zod";
import {
  ADVERTISED_DROPPED_KEYWORDS,
  ADVERTISED_PATH_SEPARATOR,
  JSON_SCHEMA_NULL_TYPE,
} from "./constants.ts";

type JsonObject = Record<string, unknown>;

/** Keywords whose value is a map from a property name to its schema. */
const PROPERTY_MAP_KEYWORD = "properties";
const REQUIRED_KEYWORD = "required";
const ALTERNATIVES_KEYWORD = "anyOf";
const TYPE_KEYWORD = "type";

const dropped: ReadonlySet<string> = new Set(ADVERTISED_DROPPED_KEYWORDS);

function isObject(node: unknown): node is JsonObject {
  return typeof node === "object" && node !== null && !Array.isArray(node);
}

function isNullSchema(node: unknown): boolean {
  return isObject(node) && node[TYPE_KEYWORD] === JSON_SCHEMA_NULL_TYPE;
}

/**
 * A value that may also be null reads as "this value, or leave it out" to a
 * model, and an optional property already says that. A single remaining
 * alternative therefore takes the place of the union.
 */
function withoutNullAlternative(node: JsonObject): JsonObject {
  const alternatives = node[ALTERNATIVES_KEYWORD];
  if (!Array.isArray(alternatives)) {
    return node;
  }
  const kept = alternatives.filter((alternative) => !isNullSchema(alternative));
  const [only] = kept;
  if (kept.length !== 1 || !isObject(only)) {
    return node;
  }
  const { [ALTERNATIVES_KEYWORD]: _union, ...rest } = node;
  return { ...only, ...rest };
}

/** Property names are data, not keywords, so only their schemas are compacted. */
function compactProperties(properties: unknown): unknown {
  if (!isObject(properties)) {
    return properties;
  }
  return Object.fromEntries(
    Object.entries(properties).map(([name, schema]) => [name, compact(schema)]),
  );
}

function compact(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(compact);
  }
  if (!isObject(node)) {
    return node;
  }
  const entries = Object.entries(withoutNullAlternative(node))
    .filter(([keyword]) => !dropped.has(keyword))
    .map(([keyword, value]) => [
      keyword,
      keyword === PROPERTY_MAP_KEYWORD ? compactProperties(value) : compact(value),
    ]);
  return Object.fromEntries(entries);
}

/** Removes one property, named by its path from the root, and its required mark. */
function hide(root: JsonObject, path: string): void {
  const names = path.split(ADVERTISED_PATH_SEPARATOR);
  const last = names.pop();
  let owner: unknown = root;
  for (const name of names) {
    owner =
      isObject(owner) && isObject(owner[PROPERTY_MAP_KEYWORD])
        ? owner[PROPERTY_MAP_KEYWORD][name]
        : undefined;
  }
  if (last === undefined || !isObject(owner) || !isObject(owner[PROPERTY_MAP_KEYWORD])) {
    // A path that names nothing is a stale list entry; it must not pass in silence.
    throw new Error(`Advertised schema has no property "${path}" to hide.`);
  }
  if (!(last in owner[PROPERTY_MAP_KEYWORD])) {
    throw new Error(`Advertised schema has no property "${path}" to hide.`);
  }
  delete owner[PROPERTY_MAP_KEYWORD][last];
  const required = owner[REQUIRED_KEYWORD];
  if (Array.isArray(required)) {
    owner[REQUIRED_KEYWORD] = required.filter((name) => name !== last);
  }
}

/**
 * Builds the schema a tool advertises from the zod schema that validates it.
 * `hidden` names properties the tool accepts but does not offer, as paths
 * such as `createIssue.priority`.
 */
function advertisedParameters(schema: z.ZodType, hidden: readonly string[] = []): JsonObject {
  const advertised = compact(z.toJSONSchema(schema));
  if (!isObject(advertised)) {
    throw new Error("A tool's parameter schema must be an object schema.");
  }
  for (const path of hidden) {
    hide(advertised, path);
  }
  return advertised;
}

/** The size a harness weighs when it decides how to load a tool. */
function advertisedSize(description: string, parameters: unknown): number {
  return description.length + JSON.stringify(parameters).length;
}

export { advertisedParameters, advertisedSize };
