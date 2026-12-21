// Tool schemas for Gemini models behind CLIProxyAPI.
//
// CLIProxyAPI translates Chat Completions function tools for Gemini into `functionDeclarations[].parameters`, Gemini's
// OpenAPI-style Schema, which rejects any field it does not know. It removes the usual JSON Schema extras itself
// (`$ref`, `$defs`, `examples`, `additionalProperties`, ...), but passes non-standard keys through. Some MCP servers
// publish such keys: the ElevenLabs MCP server marks path parameters with FastAPI's `"embed": true`, and once
// `tool_search` loaded those tools every Gemini request failed with
// `400 Invalid JSON payload received. Unknown name "embed" at 'request.tools[0].function_declarations[71].parameters...'`.
//
// Before a Gemini request this drops every key that is not a JSON Schema (draft 2020-12 and earlier) or Gemini Schema
// keyword from each schema node of the tool parameters. Literal values (`enum`, `const`, `default`, `examples`) and
// property names are kept as they are. Other models' requests are not touched: their backends accept the extra keys,
// and rewriting their tools would change cached request prefixes.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** JSON Schema keywords (core, applicator, validation, meta-data, format, content; older drafts) and Gemini Schema fields. */
const SCHEMA_KEYWORDS = new Set([
  // core
  "$schema", "$id", "$ref", "$anchor", "$dynamicRef", "$dynamicAnchor", "$recursiveRef", "$recursiveAnchor", "$vocabulary", "$comment", "$defs", "definitions",
  // applicator
  "allOf", "anyOf", "oneOf", "not", "if", "then", "else", "dependentSchemas", "dependencies", "prefixItems", "items", "additionalItems", "contains",
  "properties", "patternProperties", "additionalProperties", "propertyNames", "unevaluatedItems", "unevaluatedProperties",
  // validation
  "type", "enum", "const", "multipleOf", "maximum", "exclusiveMaximum", "minimum", "exclusiveMinimum", "maxLength", "minLength", "pattern",
  "maxItems", "minItems", "uniqueItems", "maxContains", "minContains", "maxProperties", "minProperties", "required", "dependentRequired",
  // meta-data, format, content
  "title", "description", "default", "deprecated", "readOnly", "writeOnly", "examples", "format", "contentEncoding", "contentMediaType", "contentSchema",
  // Gemini / OpenAPI Schema
  "nullable", "example", "propertyOrdering",
]);
/** Keywords whose value maps names to subschemas. */
const NAME_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
/** Keywords whose value is a subschema or an array of subschemas. */
const SUBSCHEMAS = new Set([
  "allOf", "anyOf", "oneOf", "not", "if", "then", "else", "prefixItems", "items", "additionalItems", "contains",
  "additionalProperties", "propertyNames", "unevaluatedItems", "unevaluatedProperties", "contentSchema",
]);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The schema without non-standard keys, or the same object when it has none (so unchanged tools keep their identity). */
export function stripNonStandardSchemaKeys(schema: unknown): unknown {
  if (Array.isArray(schema)) {
    const items = schema.map(stripNonStandardSchemaKeys);
    return items.every((item, index) => item === schema[index]) ? schema : items;
  }
  if (!isObject(schema)) return schema;
  let changed = false;
  const entries: [string, unknown][] = [];
  for (const [key, value] of Object.entries(schema)) {
    if (!SCHEMA_KEYWORDS.has(key)) { changed = true; continue; }
    let next = value;
    if (key === "dependencies" && isObject(value)) next = mapValues(value, (entry) => Array.isArray(entry) ? entry : stripNonStandardSchemaKeys(entry));
    else if (NAME_MAPS.has(key) && isObject(value)) next = mapValues(value, stripNonStandardSchemaKeys);
    else if (SUBSCHEMAS.has(key)) next = stripNonStandardSchemaKeys(value);
    if (next !== value) changed = true;
    entries.push([key, next]);
  }
  // fromEntries keeps names such as __proto__ as own properties.
  return changed ? Object.fromEntries(entries) : schema;
}

function mapValues(map: Record<string, unknown>, fn: (value: unknown) => unknown): Record<string, unknown> {
  let changed = false;
  const entries = Object.entries(map).map(([name, value]) => {
    const next = fn(value);
    if (next !== value) changed = true;
    return [name, next] as const;
  });
  return changed ? Object.fromEntries(entries) : map;
}

/** Whether a model ID (also routing-prefixed, e.g. `bts/gemini-4-neon-high`) names a Gemini model. */
export function isGeminiModelId(id: unknown): boolean {
  return typeof id === "string" && /^gemini-/i.test(id.slice(id.lastIndexOf("/") + 1));
}

/**
 * The Chat Completions payload with Gemini-safe tool schemas, or undefined when nothing changes: not a Gemini model,
 * no function tools, or no non-standard key in them.
 */
export function sanitizeGeminiToolPayload(payload: unknown): Record<string, unknown> | undefined {
  if (!isObject(payload) || !isGeminiModelId(payload.model) || !Array.isArray(payload.tools)) return undefined;
  let changed = false;
  const tools = payload.tools.map((tool: unknown) => {
    if (!isObject(tool) || !isObject(tool.function) || !("parameters" in tool.function)) return tool;
    const parameters = stripNonStandardSchemaKeys(tool.function.parameters);
    if (parameters === tool.function.parameters) return tool;
    changed = true;
    return { ...tool, function: { ...tool.function, parameters } };
  });
  return changed ? { ...payload, tools } : undefined;
}

/**
 * Rewrite Chat Completions requests for Gemini models so that tools with non-standard schema keys do not fail them. Only
 * the payload shape and model ID are checked, so another provider's Gemini on Chat Completions gets the same treatment.
 */
export function registerGeminiSchemaSanitizer(pi: Pick<ExtensionAPI, "on">): void {
  pi.on("before_provider_request", (event) => sanitizeGeminiToolPayload(event.payload));
}
