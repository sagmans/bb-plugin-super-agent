/**
 * The parameter schema a tool shows to the model, kept apart from the schema
 * that validates the call.
 *
 * Some harnesses refuse a tool whose name, description and schema are large
 * (see `ADVERTISED_TOOL_BUDGET_BYTES`); the model then cannot call it at all.
 * Validation keywords make up most of a schema's size and tell the model
 * little, so the advertised schema leaves them out. Where that is not enough,
 * a tool may advertise its own smaller schema that shows every field as
 * optional, and its instructions name the required ones. Every call still
 * passes the registered zod schema, which keeps each limit and answers a bad
 * value or a missing field with its own message.
 *
 * Every agent tool is registered through `registerAdvertisedTool`, so a new
 * tool cannot be registered without its compact schema. `tool-guard.ts` and
 * `tools.ts` pass the returned selections to `bb.agents.configure`.
 */

import type {
  BbPluginApi,
  PluginAgentToolContext,
  PluginAgentToolRegistrationBase,
  PluginAgentToolResult,
  PluginAgentToolSelection,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { ADVERTISED_DROPPED_KEYWORDS } from "./constants.ts";
import { ToolRegistrationError } from "./tool-registration-error.ts";

type JsonObject = Record<string, unknown>;

/** Keywords whose value maps a name to a schema: the names are data, not keywords. */
const SCHEMA_MAP_KEYWORDS: ReadonlySet<string> = new Set([
  "properties",
  "patternProperties",
  "dependentSchemas",
  "$defs",
  "definitions",
]);
/** Keywords whose value is data of the tool, not a schema, so it stays as written. */
const DATA_KEYWORDS: ReadonlySet<string> = new Set(["default", "const", "enum", "examples"]);
const ALTERNATIVES_KEYWORD = "anyOf";
const INTERSECTION_KEYWORD = "allOf";
const EXTRA_PROPERTIES_KEYWORD = "additionalProperties";
const TYPE_KEYWORD = "type";
const NULL_TYPE = "null";
/** The only root type the host accepts for a tool's parameters. */
const OBJECT_TYPE = "object";

const dropped: ReadonlySet<string> = new Set(ADVERTISED_DROPPED_KEYWORDS);

function isObject(node: unknown): node is JsonObject {
  return typeof node === "object" && node !== null && !Array.isArray(node);
}

function isNullSchema(node: unknown): boolean {
  return isObject(node) && node[TYPE_KEYWORD] === NULL_TYPE;
}

/**
 * A value that may also be null reads as "this value, or leave it out" to a
 * model. That holds because every nullable tool parameter is also optional;
 * a required nullable parameter would lose its only way to say "none".
 * zod writes the union as `anyOf` or as a list of types, by the constraints.
 */
function withoutNull(node: JsonObject): JsonObject {
  const types = node[TYPE_KEYWORD];
  if (Array.isArray(types)) {
    const kept = types.filter((type) => type !== NULL_TYPE);
    return kept.length === 1 ? { ...node, [TYPE_KEYWORD]: kept[0] } : node;
  }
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

function compactMap(map: unknown): unknown {
  if (!isObject(map)) {
    return map;
  }
  return Object.fromEntries(Object.entries(map).map(([name, schema]) => [name, compact(schema)]));
}

/**
 * Says if a keyword adds nothing the model needs. A closed object and a
 * stack of value limits only restrict; an intersection or an open object
 * with a value schema carries structure, and no tool may lose that silently.
 */
function isDroppable(keyword: string, value: unknown): boolean {
  if (keyword === EXTRA_PROPERTIES_KEYWORD) {
    return value === false;
  }
  if (keyword === INTERSECTION_KEYWORD) {
    const members = Array.isArray(value) ? value.map(compact) : [value];
    if (members.every((member) => isObject(member) && Object.keys(member).length === 0)) {
      return true;
    }
    throw new ToolRegistrationError(
      "A tool parameter uses an intersection that the advertised schema cannot express.",
    );
  }
  return dropped.has(keyword);
}

function compactValue(keyword: string, value: unknown): unknown {
  if (DATA_KEYWORDS.has(keyword)) {
    return value;
  }
  return SCHEMA_MAP_KEYWORDS.has(keyword) ? compactMap(value) : compact(value);
}

function compact(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(compact);
  }
  if (!isObject(node)) {
    return node;
  }
  const entries = Object.entries(withoutNull(node))
    .filter(([keyword, value]) => !isDroppable(keyword, value))
    .map(([keyword, value]) => [keyword, compactValue(keyword, value)]);
  return Object.fromEntries(entries);
}

/** Builds the schema a tool advertises from a zod schema. */
function advertisedParameters(schema: z.ZodType): JsonObject {
  const advertised = compact(z.toJSONSchema(schema));
  if (!isObject(advertised) || advertised[TYPE_KEYWORD] !== OBJECT_TYPE) {
    throw new ToolRegistrationError("A tool's parameter schema must be an object schema.");
  }
  return advertised;
}

/** A tool registration, plus the schema to show when it differs from the validating one. */
type AdvertisedTool<Schema extends z.ZodType> = PluginAgentToolRegistrationBase & {
  parameters: Schema;
  /**
   * Shown to the model in place of `parameters`, which stays the only
   * validator. It may leave out fields a tool takes but the instructions
   * never ask for, and, where a tool cannot fit the size limit otherwise,
   * mark every field optional: then the instructions must name each field
   * that `parameters` requires, and the refusal of a call without one names
   * the field. The smoke derives these fields and checks both.
   */
  advertised?: z.ZodType;
  execute: (
    params: z.output<Schema>,
    context: PluginAgentToolContext,
  ) => PluginAgentToolResult | Promise<PluginAgentToolResult>;
};

/**
 * Registers an agent tool and returns its selection for
 * `bb.agents.configure`, which carries the compact schema to advertise.
 */
function registerAdvertisedTool<Schema extends z.ZodType>(
  bb: BbPluginApi,
  { advertised, ...tool }: AdvertisedTool<Schema>,
): PluginAgentToolSelection {
  bb.agents.registerTool(tool);
  return { name: tool.name, parameters: advertisedParameters(advertised ?? tool.parameters) };
}

export { type AdvertisedTool, registerAdvertisedTool };
