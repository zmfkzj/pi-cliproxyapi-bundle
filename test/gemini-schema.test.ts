// src/gemini-schema.ts: non-standard tool schema keys are dropped from Gemini Chat Completions requests.
import assert from "node:assert/strict";
import test from "node:test";
import { isGeminiModelId, registerGeminiSchemaSanitizer, sanitizeGeminiToolPayload, stripNonStandardSchemaKeys } from "../src/gemini-schema.ts";

/** Shortened from mcp__elevenlabs__agents_duplicate as Pi sent it (the request Gemini rejected with `Unknown name "embed"`). */
const ELEVENLABS_PARAMETERS = {
  properties: {
    agent_id: { type: "string", description: "The id of an agent.", examples: ["agent_3701k3ttaq12ewp8b7qv5rfyszkz"], embed: true, title: "Agent Id" },
    body: { $ref: "#/$defs/Body" },
  },
  required: ["agent_id"], type: "object", additionalProperties: false,
  $defs: { Body: { type: "object", properties: { name: { anyOf: [{ type: "string", embed: true }, { type: "null" }], default: null } } } },
};

const payload = (model: string, parameters: unknown = ELEVENLABS_PARAMETERS) => ({
  model, stream: true, messages: [{ role: "user", content: "hi" }],
  tools: [
    { type: "function", function: { name: "read", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
    { type: "function", function: { name: "mcp__elevenlabs__agents_duplicate", description: "Duplicate", parameters } },
  ],
});

test("non-standard keys are removed from every schema node; keywords, literals and property names stay", () => {
  assert.deepEqual(stripNonStandardSchemaKeys(ELEVENLABS_PARAMETERS), {
    properties: {
      agent_id: { type: "string", description: "The id of an agent.", examples: ["agent_3701k3ttaq12ewp8b7qv5rfyszkz"], title: "Agent Id" },
      body: { $ref: "#/$defs/Body" },
    },
    required: ["agent_id"], type: "object", additionalProperties: false,
    $defs: { Body: { type: "object", properties: { name: { anyOf: [{ type: "string" }, { type: "null" }], default: null } } } },
  });
  // A property may be called like a non-standard key, and literal values are data, not schemas.
  const literal = { type: "object", properties: { embed: { type: "boolean", default: { embed: true }, enum: [{ embed: 1 }] } }, "x-vendor": 1,
    items: [{ type: "string", embed: true }], dependencies: { a: ["b"], c: { embed: true, type: "object" } } };
  assert.deepEqual(stripNonStandardSchemaKeys(literal), { type: "object", properties: { embed: { type: "boolean", default: { embed: true }, enum: [{ embed: 1 }] } },
    items: [{ type: "string" }], dependencies: { a: ["b"], c: { type: "object" } } });
  const clean = { type: "object", properties: { a: { type: "string" } } };
  assert.equal(stripNonStandardSchemaKeys(clean), clean, "an unchanged schema keeps its identity");
});

test("only Gemini requests are rewritten, and only the tools that need it", () => {
  for (const id of ["gemini-4-neon-high", "bts/gemini-4-neon-xhigh", "Gemini-3-pro"]) assert.equal(isGeminiModelId(id), true, id);
  for (const id of ["gpt-6.3-astra", "claude-opus-5-5", "bts/claude-gemini", undefined]) assert.equal(isGeminiModelId(id), false, String(id));

  const request = payload("gemini-4-neon-high");
  const result = sanitizeGeminiToolPayload(request) as typeof request;
  assert.ok(result);
  assert.doesNotMatch(JSON.stringify(result.tools), /"embed"/);
  assert.equal(result.tools[0], request.tools[0], "a clean tool is passed through as is");
  assert.equal(result.messages, request.messages);
  assert.match(JSON.stringify(request), /"embed"/, "the original payload is not mutated");

  assert.equal(sanitizeGeminiToolPayload(payload("gpt-6.3-astra")), undefined, "other models keep their tools (and cached prefixes)");
  assert.equal(sanitizeGeminiToolPayload(payload("gemini-4-neon-high", { type: "object", properties: {} })), undefined, "nothing to strip");
  assert.equal(sanitizeGeminiToolPayload({ model: "gemini-4-neon-high" }), undefined, "no tools");
  assert.equal(sanitizeGeminiToolPayload("raw"), undefined);
});

test("the before_provider_request handler returns the rewritten payload or undefined", () => {
  const handlers: Record<string, (event: { payload: unknown }) => unknown> = {};
  registerGeminiSchemaSanitizer({ on: ((name: string, handler: (event: { payload: unknown }) => unknown) => { handlers[name] = handler; }) as never });
  const handler = handlers.before_provider_request;
  assert.ok(handler);
  assert.doesNotMatch(JSON.stringify(handler({ payload: payload("bts/gemini-4-neon-high") })), /"embed"/);
  assert.equal(handler({ payload: payload("claude-opus-5-5") }), undefined);
});
