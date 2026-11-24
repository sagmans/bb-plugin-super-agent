/**
 * Finds the required fields a tool hides from the model, by comparing the
 * schema it registers with the one it shows. The advertised smoke uses it to
 * check every such field without a hand-kept list.
 */

const PROPERTIES_KEYWORD = "properties";

/** A required field the model cannot see: its path from the root of the input. */
type HiddenField = readonly string[];

const REQUIRED_KEYWORD = "required";
const ALTERNATIVES_KEYWORD = "anyOf";

function asObject(node: unknown): Record<string, unknown> {
  return typeof node === "object" && node !== null && !Array.isArray(node)
    ? (node as Record<string, unknown>)
    : {};
}

/** The object schema behind an optional or nullable union, so nested fields compare too. */
function objectSchema(node: unknown): Record<string, unknown> {
  const schema = asObject(node);
  const alternatives = schema[ALTERNATIVES_KEYWORD];
  if (!Array.isArray(alternatives)) {
    return schema;
  }
  return asObject(alternatives.find((member) => PROPERTIES_KEYWORD in asObject(member)));
}

function requiredOf(schema: Record<string, unknown>): string[] {
  const required = schema[REQUIRED_KEYWORD];
  return Array.isArray(required) ? required.map(String) : [];
}

/**
 * The required fields of `registered` that `advertised` does not mark
 * required, through nested objects. Read from data, so each field a tool
 * hides is checked without being listed here.
 */
function hiddenFields(
  registered: unknown,
  advertised: unknown,
  path: HiddenField = [],
): HiddenField[] {
  const full = objectSchema(registered);
  const shown = objectSchema(advertised);
  const shownRequired = new Set(requiredOf(shown));
  const here = requiredOf(full)
    .filter((field) => !shownRequired.has(field))
    .map((field) => [...path, field]);
  const fullProperties = propertiesOf(full);
  const shownProperties = propertiesOf(shown);
  const nested = Object.keys(shownProperties).flatMap((field) =>
    field in fullProperties
      ? hiddenFields(fullProperties[field], shownProperties[field], [...path, field])
      : [],
  );
  return [...here, ...nested];
}

/**
 * An input that leaves out every hidden field but keeps each parent object,
 * so validation reaches the nested ones and names them all.
 */
function inputWithout(hidden: readonly HiddenField[]): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  for (const field of hidden) {
    let node = input;
    for (const parent of field.slice(0, -1)) {
      node[parent] ??= {};
      node = node[parent] as Record<string, unknown>;
    }
  }
  return input;
}

function propertiesOf(schema: Record<string, unknown>): Record<string, unknown> {
  return asObject(schema[PROPERTIES_KEYWORD]);
}

export { type HiddenField, hiddenFields, inputWithout };
