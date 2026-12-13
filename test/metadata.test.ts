// src/metadata.ts: the metadata state the overlay's src/catalog.ts publishes, the warning for an active model registered
// with fallback limits, and the `/cliproxyapi-bundle doctor` item. The overlay side (what is published) is covered in
// overlay.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { checkCliproxyapi, type BundleState } from "../src/doctor.ts";
import { METADATA_STATE_KEY, fallbackLimitsNotice, metadataItem, readMetadataState, registerMetadataNotice, type MetadataState } from "../src/metadata.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-13T03:00:00Z");
const STATE: MetadataState = {
  providerName: "cliproxyapi", metadataSource: "cache", metadataUpdatedAt: NOW - 20 * DAY,
  unmatchedModelIds: ["gpt-6.4-astra", "gpt-image-2.6", "claude-opus-5-5-high"], bundledModelIds: ["bts/gpt-6.3-astra", "gpt-6.3-astra"],
  fallbackMaxTokens: 16_384,
};
const scopeOf = (state: unknown) => ({ [METADATA_STATE_KEY]: state });
/** The provider's defaults for an unmatched GPT-6 model. */
const UNMATCHED = { provider: "cliproxyapi", id: "gpt-6.4-astra", contextWindow: 272_000, maxTokens: 16_384 };

test("the published state is read as is; a missing or malformed one is ignored", () => {
  assert.deepEqual(readMetadataState(scopeOf(STATE)), STATE);
  assert.equal(readMetadataState({}), undefined, "nothing published (overlay skipped, separate install)");
  for (const bad of [null, "x", { ...STATE, providerName: 1 }, { ...STATE, unmatchedModelIds: [1] }, { ...STATE, bundledModelIds: "a" }, { ...STATE, metadataSource: "other" },
    { ...STATE, fallbackMaxTokens: undefined }]) {
    assert.equal(readMetadataState(scopeOf(bad)), undefined, JSON.stringify(bad));
  }
});

test("only an active model of this provider without metadata gets the warning, with its registered limits and the fix", () => {
  const notice = fallbackLimitsNotice(STATE, UNMATCHED);
  assert.match(notice ?? "", /^cliproxyapi\/gpt-6\.4-astra has no models\.dev metadata: it is registered with fallback limits \(context 272,000, output 16,384 tokens, price 0\)/);
  assert.match(notice ?? "", /\/cliproxyapi refresh metadata/);
  assert.match(notice ?? "", /\/cliproxyapi aliases/);
  assert.match(notice ?? "", /modelOverrides/);
  assert.equal(fallbackLimitsNotice(STATE, { ...UNMATCHED, id: "gpt-6.3-astra" }), undefined, "described by the installed catalog");
  assert.equal(fallbackLimitsNotice(STATE, { ...UNMATCHED, id: "gpt-6.2-astra" }), undefined, "described by the snapshot");
  assert.equal(fallbackLimitsNotice(STATE, { ...UNMATCHED, provider: "openai" }), undefined, "another provider's model of the same id");
  // Observed right after the first rollout: the user's default model is a CLIProxyAPI alias with limits set in models.json.
  assert.equal(fallbackLimitsNotice(STATE, { provider: "cliproxyapi", id: "claude-opus-5-5-high", contextWindow: 1_000_000, maxTokens: 128_000 }), undefined,
    "unmatched, but its limits were set by hand: no warning");
  assert.match(fallbackLimitsNotice(STATE, { provider: "cliproxyapi", id: "claude-opus-5-5-high", contextWindow: 1_000_000, maxTokens: 16_384 }) ?? "", /output 16,384 tokens/,
    "only the window was overridden: the output limit is still the fallback one");
  assert.match(fallbackLimitsNotice(STATE, { provider: "cliproxyapi", id: "gpt-6.4-astra" }) ?? "", /context unknown, output unknown tokens/, "limits not reported by the host");
  assert.equal(fallbackLimitsNotice({ ...STATE, metadataSource: "disabled" }, UNMATCHED), undefined, "metadata is off by choice");
  assert.equal(fallbackLimitsNotice(undefined, UNMATCHED), undefined);
  assert.equal(fallbackLimitsNotice(STATE, undefined), undefined);
});

test("the warning is shown once per model, at session start and on a model change, and goes to stderr without a UI", () => {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  const pi = { on: (name: string, handler: (event: unknown, ctx: unknown) => void) => { handlers.set(name, handler); } };
  const scope = scopeOf(STATE);
  const stderr: string[] = [];
  registerMetadataNotice(pi as never, { scope, warn: (message) => stderr.push(message) });
  assert.deepEqual([...handlers.keys()], ["session_start", "model_select"]);

  const shown: [string, string | undefined][] = [];
  const ui = { notify: (message: string, level?: string) => { shown.push([message, level]); } };
  handlers.get("session_start")!({ reason: "startup" }, { hasUI: true, ui, model: { provider: "cliproxyapi", id: "gpt-6.2-astra" } });
  assert.deepEqual(shown, [], "a described model: nothing");
  handlers.get("model_select")!({ model: UNMATCHED, source: "set" }, { hasUI: true, ui });
  assert.equal(shown.length, 1);
  assert.equal(shown[0]![1], "warning");
  assert.match(shown[0]![0], /^cliproxyapi\/gpt-6\.4-astra has no models\.dev metadata/);
  handlers.get("model_select")!({ model: UNMATCHED, source: "cycle" }, { hasUI: true, ui });
  handlers.get("session_start")!({ reason: "resume" }, { hasUI: true, ui, model: UNMATCHED });
  assert.equal(shown.length, 1, "not repeated for the same model");

  handlers.get("session_start")!({ reason: "startup" }, { hasUI: false, ui, model: { ...UNMATCHED, id: "gpt-image-2.6", contextWindow: 128_000 } });
  assert.equal(shown.length, 1, "no UI: not through ctx.ui");
  assert.equal(stderr.length, 1);
  assert.match(stderr[0]!, /^\[pi-cliproxyapi-bundle\] cliproxyapi\/gpt-image-2\.6 has no models\.dev metadata: .*context 128,000/);
  handlers.get("session_start")!({ reason: "startup" }, { hasUI: true, ui });
  assert.equal(shown.length, 1, "no active model: nothing");

  // The state is read at each event: a refresh that now describes the model stops the warning for later models.
  (scope as Record<symbol, unknown>)[METADATA_STATE_KEY] = { ...STATE, unmatchedModelIds: [] };
  handlers.get("model_select")!({ model: { ...UNMATCHED, id: "another-model" } }, { hasUI: true, ui });
  assert.equal(shown.length, 1);
});

test("doctor item: a snapshot older than the installed catalog warns with the refresh command; otherwise ok with the unmatched count", () => {
  assert.deepEqual(metadataItem(STATE, NOW), {
    name: "model metadata", status: "warn", optional: true,
    detail: "the models.dev snapshot (20 days old) does not know 2 models (bts/gpt-6.3-astra, gpt-6.3-astra); the installed catalog describes them; "
      + "3 models without metadata use fallback limits and price 0 unless overridden (list: /cliproxyapi aliases)",
    action: "Run /cliproxyapi refresh metadata to renew the snapshot",
  });
  const many = metadataItem({ ...STATE, unmatchedModelIds: [], bundledModelIds: Array.from({ length: 11 }, (_, index) => `m${index}`) }, NOW);
  assert.match(many?.detail ?? "", /does not know 11 models \(m0, m1, m2, m3, m4, m5, m6, m7, and 3 more\); the installed catalog describes them$/);
  assert.deepEqual(metadataItem({ ...STATE, bundledModelIds: [], unmatchedModelIds: ["gpt-image-2.6"], metadataUpdatedAt: NOW - 3_600_000 }, NOW),
    { name: "model metadata", status: "ok", detail: "metadata from the models.dev snapshot (less than a day old); 1 model without metadata uses fallback limits and price 0 unless overridden (list: /cliproxyapi aliases)" });
  assert.deepEqual(metadataItem({ providerName: "cpa", metadataSource: "bundled", unmatchedModelIds: [], bundledModelIds: [], fallbackMaxTokens: 16_384 }, NOW),
    { name: "model metadata", status: "ok", detail: "metadata from the installed catalog (no models.dev snapshot yet)" });
  assert.match(metadataItem({ ...STATE, metadataSource: "disabled" }, NOW)?.detail ?? "", /models\.dev metadata is disabled/);
  assert.equal(metadataItem(undefined, NOW), undefined);
});

test("doctor reports the item only for a provider this bundle loaded", async () => {
  const fetch = (async () => new Response("{}")) as typeof globalThis.fetch;
  const run = async (state: BundleState, metadataScope: object) =>
    (await checkCliproxyapi({ env: { CLIPROXYAPI_API_KEY: "k" }, agentDir: "/nonexistent-agent", homeDir: "/nonexistent-home", fetch, timeoutMs: 500, state, metadataScope }))
      .items.find((item) => item.name === "model metadata");
  const loaded: BundleState = { decision: { load: true, reason: "bundled" }, loaded: true, separateInstalls: () => [] };
  assert.equal((await run(loaded, scopeOf(STATE)))?.status, "warn");
  assert.equal(await run(loaded, {}), undefined, "nothing published");
  assert.equal(await run({ decision: { load: false, reason: "installed on its own" }, separateInstalls: () => ["/a/settings.json"] }, scopeOf(STATE)), undefined);
  assert.equal(await run({ decision: { load: true, reason: "bundled" }, loadError: "x", separateInstalls: () => [] }, scopeOf(STATE)), undefined, "the provider did not load");
});
