// The source overlay of pi-cliproxyapi-provider (src/overlay.ts, overlay/): the routing-prefix metadata fix in
// src/matching.ts, checked through the provider's own buildProviderModels in a generated copy of the installed package,
// against an unmodified copy of the same package, the measured prompt-cache lifetimes and verified Responses tool
// behavior in src/registration.ts and src/codex-compat.ts, and the bundled-catalog fill of models the snapshot lacks in
// src/catalog.ts (ProviderCatalog). The real Pi loader and stream paths are covered in pi-load.test.ts and pi-stream.test.ts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { upstreamPackageDir } from "../src/index.ts";
import { changedUpstreamFiles, prepareProviderOverlay, readOverlayManifest } from "../src/overlay.ts";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const providerDir = upstreamPackageDir();
const root = mkdtempSync(join(tmpdir(), "pi-cliproxyapi-overlay-"));
test.after(() => rmSync(root, { recursive: true, force: true }));

const prepared = prepareProviderOverlay({ providerDir, targetRoot: join(root, "overlay") });
assert.equal(prepared.status, "applied", JSON.stringify(prepared));
const patchedDir = (prepared as { dir: string }).dir;
// An unmodified copy outside node_modules, so Node can load its TypeScript the same way.
const baselineDir = join(root, "baseline");
cpSync(providerDir, baselineDir, { recursive: true });

type Model = { id: string; name: string; reasoning: boolean; api?: string; thinkingLevelMap?: Record<string, string | null>; input: string[]; cost: unknown; contextWindow: number; maxTokens: number };
type Built = { models: Model[]; stats: { unmatchedModelIds: string[]; matchMethods: Record<string, number> } };
type Build = (cpa: { id: string; owned_by?: string }[], catalog: Record<string, unknown>, aliases: Record<string, string>,
  mode?: string, overrides?: Record<string, unknown>, fallback?: string | null, limits?: Record<string, unknown>) => Built;
type Match = (cpa: { id: string; owned_by?: string }, catalog: Record<string, unknown>, aliases: Record<string, string>, fallback?: string | null)
  => { metadataId: string; method: string } | undefined;

type Normalize = (models: Model[], providerBaseUrl?: string) => (Model & { promptCache?: { short?: number; long?: number }; baseUrl?: string; compat?: Record<string, unknown> })[];
type Rewrite = (payload: unknown, model: { provider: string; api: string; id: string }, providerName: string) => unknown;
type Snapshot = { metadataSource: string; metadataUpdatedAt?: number; built: Built & { stats: { total: number; enriched: number; unmatched: number } }; bundledModelIds?: string[] };
type CatalogModule = {
  ProviderCatalog: new (options: { config: Record<string, unknown>; gpt56ContextWindow: string; bundledModelsDevPath: string }) => { load(): Promise<Snapshot> };
  fillUnmatchedFromBundled?: (built: Built, cpa: { id: string; owned_by?: string }[], buildFromBundled: (models: { id: string; owned_by?: string }[]) => Built)
    => { built: Built; bundledModelIds: string[] };
  METADATA_STATE_KEY?: symbol;
};
const load = async (dir: string) => ({
  build: (await import(pathToFileURL(join(dir, "src", "provider.ts")).href)).buildProviderModels as Build,
  match: (await import(pathToFileURL(join(dir, "src", "matching.ts")).href)).findMetadataMatch as Match,
  normalize: (await import(pathToFileURL(join(dir, "src", "registration.ts")).href)).normalizeProviderModels as Normalize,
  rewrite: (await import(pathToFileURL(join(dir, "src", "codex-compat.ts")).href)).rewriteCodexCompatibleToolPayload as Rewrite,
  catalog: await import(pathToFileURL(join(dir, "src", "catalog.ts")).href) as CatalogModule,
  config: (await import(pathToFileURL(join(dir, "src", "config.ts")).href)) as { DEFAULT_CONFIG: Record<string, unknown>; providerCacheKey(config: { providerName: string; baseUrl: string }): string },
});
const patched = await load(patchedDir);
const baseline = await load(baselineDir);

const meta = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, sourceProvider: id.split("/")[0], ...extra });
const OPUS = meta("anthropic/claude-opus-5-5", {
  name: "Claude Opus 5.5", reasoning: true,
  reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
  modalities: { input: ["text", "image"], output: ["text"] },
  limit: { context: 1_000_000, output: 128_000 },
  cost: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
});
const CATALOG: Record<string, unknown> = {
  "anthropic/claude-opus-5-5": OPUS,
  "openai/gpt-x": meta("openai/gpt-x", { reasoning: true, limit: { context: 400_000, output: 64_000 } }),
  "google/dup-model": meta("google/dup-model", { limit: { context: 1, output: 1 } }),
  "mistral/dup-model": meta("mistral/dup-model", { limit: { context: 2, output: 2 } }),
  "openrouter/fb-model": meta("openrouter/fb-model", { limit: { context: 3, output: 3 } }),
  "vercel/fb-model": meta("vercel/fb-model", { limit: { context: 4, output: 4 } }),
  "bts/exact-key": meta("bts/exact-key", { limit: { context: 5, output: 5 } }),
};
const one = (build: Build, id: string, owned_by?: string, aliases: Record<string, string> = {}, overrides: Record<string, unknown> = {}, fallback: string | null = "openrouter") => {
  const built = build([{ id, ...(owned_by ? { owned_by } : {}) }], CATALOG, aliases, "canonical", overrides, fallback);
  return { model: built.models[0]!, unmatched: built.stats.unmatchedModelIds };
};

test("reported failure: bts/claude-opus-5-5 gets the Anthropic metadata, thinking map included, and keeps its id", () => {
  const before = one(baseline.build, "bts/claude-opus-5-5", "anthropic");
  assert.equal(before.model.reasoning, false, "upstream 0.16.13 leaves the routed id on defaults");
  assert.deepEqual(before.unmatched, ["bts/claude-opus-5-5"]);

  const { model, unmatched } = one(patched.build, "bts/claude-opus-5-5", "anthropic");
  assert.deepEqual(unmatched, []);
  assert.equal(model.id, "bts/claude-opus-5-5", "the request to the proxy still names the routed id");
  assert.equal(model.reasoning, true);
  assert.equal(model.api, "anthropic-messages");
  assert.deepEqual(model.thinkingLevelMap, { minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max", off: null });
  assert.deepEqual(model.input, ["text", "image"]);
  assert.deepEqual(model.cost, { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
  assert.equal(model.contextWindow, 1_000_000);
  assert.equal(model.maxTokens, 128_000);
  const plain = one(patched.build, "claude-opus-5-5", "anthropic").model;
  assert.deepEqual({ ...model, id: plain.id }, plain, "the same model as the unprefixed id, apart from the id");
});

test("the full id keeps every upstream rule first: alias, exact key, and an alias of the remainder only when nothing matched", () => {
  assert.deepEqual(patched.match({ id: "bts/claude-opus-5-5", owned_by: "anthropic" }, CATALOG, { "bts/claude-opus-5-5": "openai/gpt-x" }),
    { metadataId: "openai/gpt-x", metadata: CATALOG["openai/gpt-x"], method: "alias" }, "an alias of the routed id wins");
  assert.equal(patched.match({ id: "bts/exact-key", owned_by: "anthropic" }, CATALOG, {})?.metadataId, "bts/exact-key", "an exact catalog key wins");
  assert.equal(patched.match({ id: "bts/claude-opus-5-5", owned_by: "anthropic" }, CATALOG, { "bts/claude-opus-5-5": "missing/key" })?.metadataId,
    "anthropic/claude-opus-5-5", "an alias to a missing key is ignored, as upstream does, and the remainder resolves");
  assert.deepEqual(patched.match({ id: "bts/my-claude", owned_by: "local" }, CATALOG, { "my-claude": "anthropic/claude-opus-5-5" }),
    { metadataId: "anthropic/claude-opus-5-5", metadata: OPUS, method: "alias" }, "an alias of the remainder applies to its routed ids");
  assert.equal(patched.match({ id: "bts/claude-opus-5-5", owned_by: "anthropic" }, CATALOG, { "claude-opus-5-5": "openai/gpt-x" })?.metadataId,
    "openai/gpt-x", "the remainder resolves exactly like the unprefixed id, its alias included");
});

test("nested and provider-qualified prefixes are removed one segment at a time", () => {
  assert.equal(patched.match({ id: "team/bts/claude-opus-5-5", owned_by: "anthropic" }, CATALOG, {})?.metadataId, "anthropic/claude-opus-5-5");
  assert.deepEqual(patched.match({ id: "bts/anthropic/claude-opus-5-5", owned_by: "cpa" }, CATALOG, {}),
    { metadataId: "anthropic/claude-opus-5-5", metadata: OPUS, method: "exact" }, "a provider-qualified remainder meets its catalog key first");
  for (const id of ["bts/", "bts//", "/"]) assert.equal(patched.match({ id, owned_by: "anthropic" }, CATALOG, {}), undefined, id);
});

test("ambiguous and unknown remainders stay unmatched; owner and fallback rules still decide", () => {
  assert.equal(patched.match({ id: "bts/dup-model", owned_by: "local" }, CATALOG, {}, null), undefined, "two providers publish dup-model");
  assert.equal(patched.match({ id: "bts/dup-model", owned_by: "google" }, CATALOG, {}, null)?.metadataId, "google/dup-model", "canonical owner");
  assert.equal(patched.match({ id: "bts/dup-model", owned_by: "mistral-proxy" }, CATALOG, {}, null)?.metadataId, "mistral/dup-model", "owner hint");
  assert.equal(patched.match({ id: "bts/fb-model", owned_by: "local" }, CATALOG, {}, "openrouter")?.method, "provider-fallback");
  assert.equal(patched.match({ id: "bts/fb-model", owned_by: "local" }, CATALOG, {}, null), undefined, "fallback disabled");
  const unknown = one(patched.build, "bts/unknown-model", "anthropic");
  assert.deepEqual(unknown.unmatched, ["bts/unknown-model"]);
  assert.equal(unknown.model.reasoning, false);
  assert.deepEqual(unknown.model, one(baseline.build, "bts/unknown-model", "anthropic").model, "defaults as before");
});

test("overrides stay keyed by the routed id and apply on top of the resolved metadata", () => {
  const { model } = one(patched.build, "bts/claude-opus-5-5", "anthropic", {}, { "bts/claude-opus-5-5": { reasoning: false, contextWindow: 272_000, maxTokens: 32_768 } });
  assert.equal(model.reasoning, false);
  assert.equal(model.contextWindow, 272_000);
  assert.equal(model.maxTokens, 32_768);
  assert.equal(model.api, "anthropic-messages");
  const other = one(patched.build, "bts/claude-opus-5-5", "anthropic", {}, { "claude-opus-5-5": { reasoning: false, contextWindow: 128_000 } }).model;
  assert.equal(other.reasoning, true, "an override of the unprefixed id does not reach the routed id");
  assert.equal(other.contextWindow, 1_000_000);
});

test("with the package's real catalog, every id the upstream rules match builds exactly as before", () => {
  const catalog = JSON.parse(readFileSync(join(providerDir, "data", "models-dev-fallback.json"), "utf8")) as Record<string, { sourceProvider?: string }>;
  const cpa = Object.keys(catalog).flatMap(key => {
    const [provider, ...rest] = key.split("/");
    return [{ id: rest.join("/"), owned_by: provider! }, { id: key, owned_by: provider! }];
  });
  const before = baseline.build(cpa, catalog, {}, "canonical", {}, "openrouter");
  const after = patched.build(cpa, catalog, {}, "canonical", {}, "openrouter");
  const unmatched = new Set(before.stats.unmatchedModelIds);
  const changed = before.models.filter((model, index) => !unmatched.has(model.id) && JSON.stringify(model) !== JSON.stringify(after.models[index]));
  assert.deepEqual(changed.map(model => model.id), []);
  assert.ok(after.stats.unmatchedModelIds.every(id => unmatched.has(id)), "nothing upstream matched becomes unmatched");

  const routed = patched.build([{ id: "bts/claude-opus-5-5", owned_by: "anthropic" }, { id: "claude-opus-5-5", owned_by: "anthropic" }], catalog, {}, "canonical", {}, "openrouter");
  assert.deepEqual(routed.stats.unmatchedModelIds, []);
  assert.equal(routed.models[0]!.reasoning, true);
  assert.deepEqual({ ...routed.models[0]!, id: "claude-opus-5-5" }, routed.models[1], "the routed id gets the real Anthropic entry");
});

test("guard: the overlay applies only to the upstream file it was written for, and the locked version is that file", () => {
  const manifest = readOverlayManifest();
  assert.deepEqual(changedUpstreamFiles(providerDir, manifest), [],
    "the installed provider changed a file the overlay replaces: port overlay/ to it (overlay/README.md) before updating");
  const lock = JSON.parse(readFileSync(join(packageDir, "package-lock.json"), "utf8")) as { packages: Record<string, { version: string }> };
  const installed = JSON.parse(readFileSync(join(providerDir, "package.json"), "utf8")) as { version: string };
  assert.equal(installed.version, lock.packages["node_modules/pi-cliproxyapi-provider"]!.version);

  const changed = join(root, "changed-provider");
  cpSync(providerDir, changed, { recursive: true });
  writeFileSync(join(changed, "src", "matching.ts"), `${readFileSync(join(changed, "src", "matching.ts"), "utf8")}\n// upstream change\n`);
  const skipped = prepareProviderOverlay({ providerDir: changed, targetRoot: join(root, "skipped") });
  assert.equal(skipped.status, "skipped");
  assert.match(skipped.detail, /changed src\/matching\.ts since the overlay was written for 0\.16\.13; the unmodified provider is loaded/);
  assert.equal(existsSync(join(root, "skipped")), false, "nothing is generated");

  const other = join(root, "other-package");
  mkdirSync(other);
  writeFileSync(join(other, "package.json"), JSON.stringify({ name: "something-else", version: "1.0.0" }));
  assert.equal(prepareProviderOverlay({ providerDir: other, targetRoot: join(root, "other") }).status, "skipped");
});

test("registration: the measured Gemini 4 Neon models (also routing-prefixed) get a 2400 s promptCache; unrelated models normalize as before", () => {
  const model = (id: string, api = "openai-completions", extra: Record<string, unknown> = {}): Model => ({ id, name: id, reasoning: true, api, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_048_576, maxTokens: 65_536, ...extra });
  const measured = ["gemini-4-neon-xhigh", "gemini-4-neon-high", "bts/gemini-4-neon-xhigh", "team/bts/gemini-4-neon-high", "Gemini-4-Neon-XHigh"];
  const others = [model("gemini-4-neon-low"), model("gemini-4-neon"), model("gemini-3-flash"), model("gemini-4-neon-xhigh-preview"), model("x-gemini-4-neon-xhigh"),
    model("claude-opus-5-5", "anthropic-messages"), model("bts/claude-opus-5-5", "anthropic-messages"), model("gpt-6-astra", "openai-responses")];
  const models = [...measured.map(id => model(id)), ...others];
  const base = "http://127.0.0.1:8317/v1";
  const after = patched.normalize(models, base);
  const before = baseline.normalize(models, base);
  for (const [index, id] of measured.entries()) {
    assert.deepEqual(after[index]!.promptCache, { short: 2400, long: 2400 }, id);
    assert.equal(after[index]!.id, id, "the id is not rewritten");
    const { promptCache: _cache, ...rest } = after[index]!;
    assert.deepEqual(rest, before[index], `${id}: nothing else changes`);
  }
  const claudeEffort = (entry: (typeof before)[number]) => entry.api === "anthropic-messages" ? { ...entry, compat: { ...entry.compat, supportsMidConvoEffort: true } } : entry;
  assert.deepEqual(after.slice(measured.length), before.slice(measured.length).map(claudeEffort), "GPT and unmeasured Gemini models normalize exactly as upstream, Claude except for its effort flag");
  for (const normalized of after.slice(measured.length)) assert.equal("promptCache" in normalized, false, normalized.id);
  const claude = after.find(entry => entry.id === "bts/claude-opus-5-5")!;
  assert.deepEqual(claude.compat, { supportsMidConvoEffort: true, supportsStrictMode: false, forceAdaptiveThinking: true });
  assert.equal(claude.baseUrl, "http://127.0.0.1:8317");
  // A lifetime the model already carries wins; the shared table is not mutated through a result.
  const own = patched.normalize([model("gemini-4-neon-xhigh", "openai-completions", { promptCache: { short: 600 } })])[0]!;
  assert.deepEqual(own.promptCache, { short: 600 });
  after[0]!.promptCache!.short = 1;
  assert.deepEqual(patched.normalize([model("gemini-4-neon-xhigh")])[0]!.promptCache, { short: 2400, long: 2400 });
});

test("registration: only exact verified Responses IDs get anchored tools; explicit compat wins and effort is unchanged", () => {
  const base = one(patched.build, "gpt-6.3-astra", "openai").model;
  const verified = ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra"].map(id => ({ ...base, id, api: "openai-responses" }));
  const nonTargets = [
    ...["bts/gpt-6.3-astra", "openai/gpt-6.2-sol", "gpt-6.2-astra-preview", "GPT-6.3-ASTRA", "gpt-6.3-sol"].map(id => ({ ...verified[0]!, id })),
    ...[undefined, "openai-completions", "anthropic-messages", "openai-codex-responses", "azure-openai-responses"].map(api => ({ ...verified[0]!, api })),
  ];
  assert.deepEqual(patched.normalize(nonTargets), baseline.normalize(nonTargets));
  const defaults = { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true };
  assert.deepEqual(patched.normalize(verified), baseline.normalize(verified).map(model => ({ ...model, compat: { ...defaults, ...model.compat } })));
  for (const flag of Object.keys(defaults)) {
    const compat = { [flag]: false, supportsMaxOutputTokens: false };
    const model = { ...verified[0]!, compat };
    assert.deepEqual(patched.normalize([model])[0]?.compat, { ...defaults, ...compat, supportsStrictMode: false });
  }
});

test("registration: only exact verified Claude IDs on Anthropic Messages get per-message effort; explicit compat wins", () => {
  const base = { ...one(patched.build, "claude-opus-5-5", "anthropic").model, api: "anthropic-messages" };
  const names = ["opus-5-6", "opus-5-5", "opus-5", "sonnet-5-6", "sonnet-5-5", "haiku-5-5", "fable-5-2", "fable-5-1"].map(name => `claude-${name}`);
  const verified = [...names, ...names.map(id => `bts/${id}`)].map(id => ({ ...base, id }));
  assert.deepEqual(patched.normalize(verified), baseline.normalize(verified).map(model => ({ ...model, compat: { ...model.compat, supportsMidConvoEffort: true } })));
  const nonTargets = [
    ...["team/claude-opus-5-6", "claude-opus-5-5-high", "claude-opus-4-8", "claude-sonnet-5", "claude-fable-5", "CLAUDE-OPUS-5-6"].map(id => ({ ...base, id })),
    ...[undefined, "openai-completions", "openai-responses"].map(api => ({ ...base, id: "claude-opus-5-6", api })),
  ];
  assert.deepEqual(patched.normalize(nonTargets), baseline.normalize(nonTargets));
  const optedOut = { ...base, id: "claude-opus-5-6", compat: { supportsMidConvoEffort: false } };
  assert.equal(patched.normalize([optedOut])[0]?.compat?.supportsMidConvoEffort, false);
});

test("Codex adapter: only function tools in verified developer batches change, without mutating the payload", () => {
  const model = { provider: "cliproxyapi", api: "openai-responses", id: "gpt-6.3-astra" };
  const fn = { type: "function", name: "echo", strict: false };
  const custom = { type: "custom", name: "raw" };
  const batch = { type: "additional_tools", role: "developer", tools: [fn, custom, null] };
  const unrelated = [{ ...batch, role: "user" }, { ...batch, type: "tool_search_output" }, { ...batch, tools: null }, null];
  const payload = { tools: [fn], input: [batch, ...unrelated] };
  const original = structuredClone(payload);
  const adapted = patched.rewrite(payload, model, model.provider);
  const rewritten = { ...fn, strict: null };
  assert.deepEqual(adapted, { tools: [rewritten], input: [{ ...batch, tools: [rewritten, custom, null] }, ...unrelated] });
  assert.deepEqual(payload, original);
  assert.equal(patched.rewrite(adapted, model, model.provider), undefined, "already adapted");
  for (const other of [{ ...model, provider: "other" }, { ...model, id: "route/gpt-6.3-astra" }, { ...model, id: "gpt-6-astra" },
    { ...model, api: "openai-codex-responses" }, { ...model, api: "openai-completions" }]) {
    assert.deepEqual(patched.rewrite(payload, other, model.provider), baseline.rewrite(payload, other, model.provider));
  }
});

// --- src/catalog.ts: bundled catalog for models the models.dev snapshot does not know ---
const GPT = (id: string, context: number) => meta(`openai/${id}`, { reasoning: true, modalities: { input: ["text", "image"], output: ["text"] },
  limit: { context, output: 128_000 }, cost: { input: 8, output: 40, cache_read: 0.4, cache_write: 10 } });
test("full uses models.dev context across providers even when the route advertises 272k", () => {
  const id = "gpt-6.3-astra";
  const models = [{ id, owned_by: "openai", context_window: 272_000 }, { id: "claude-opus-5-5", owned_by: "anthropic" }];
  const limits = Object.fromEntries(models.map(model => [model.id, { contextWindow: 272_000, maxTokens: 32_768, input: ["text"] }]));
  const catalog = { ...CATALOG, [`openai/${id}`]: GPT(id, 1_050_000) };
  const build = (side: typeof patched, mode: string, metadata: Record<string, unknown> = catalog, overrides = {}) =>
    side.build(models, metadata, {}, mode, overrides, "openrouter", limits).models;
  const upstream = build(baseline, "full");
  assert.equal(upstream[0]!.contextWindow, 272_000);
  assert.deepEqual(build(patched, "full"), [{ ...upstream[0], contextWindow: 1_050_000 }, { ...upstream[1], contextWindow: 1_000_000 }],
    "keep proxy output limits and input modalities");
  assert.deepEqual(build(patched, "canonical"), build(baseline, "canonical"));
  assert.equal(build(patched, "full", { [`openai/${id}`]: GPT(id, 800_000) })[0]!.contextWindow, 800_000);
  assert.equal(build(patched, "full", catalog, { [id]: { contextWindow: 512_000 } })[0]!.contextWindow, 512_000);
  assert.deepEqual(build(patched, "full", {}), build(baseline, "full", {}));
  for (const context of [undefined, 0, -1, "1000000"]) {
    const incomplete = { [`openai/${id}`]: meta(`openai/${id}`, { limit: { context } }) };
    assert.equal(build(patched, "full", incomplete)[0]!.contextWindow, 272_000);
  }
});

/** A snapshot fetched before gpt-6.3-astra existed, and the catalog a later provider release bundles. */
const OLD_SNAPSHOT = { "openai/gpt-6.2-astra": GPT("gpt-6.2-astra", 1_050_000) };
const BUNDLED_CATALOG = { "openai/gpt-6.2-astra": GPT("gpt-6.2-astra", 999_000), "openai/gpt-6.3-astra": GPT("gpt-6.3-astra", 1_050_000) };
const CPA_MODELS = [{ id: "bts/gpt-6.3-astra", owned_by: "openai" }, { id: "gpt-6.2-astra", owned_by: "openai" }, { id: "gpt-6.3-astra", owned_by: "openai" }, { id: "mystery-model", owned_by: "local" }];

/**
 * Run ProviderCatalog.load() of `side` in an isolated home (the provider keeps its snapshots under the home directory):
 * the CPA model snapshot, an optional models.dev snapshot and a bundled catalog file.
 */
async function loadCatalog(side: typeof patched, options: { snapshot?: Record<string, unknown>; bundled?: Record<string, unknown> | "unreadable"; modelsDevEnabled?: boolean }) {
  const home = mkdtempSync(join(root, "home-"));
  const previous = process.env.HOME;
  process.env.HOME = home;
  try {
    assert.equal(homedir(), home, "the provider resolves its cache under the isolated home");
    const config = { ...side.config.DEFAULT_CONFIG, providerName: "cliproxyapi", baseUrl: "http://127.0.0.1:9/v1", modelsDevEnabled: options.modelsDevEnabled ?? true };
    const cache = join(home, ".cache", "pi-cliproxyapi-provider");
    const fetchedAt = Date.parse("2026-11-23T14:18:29Z");
    mkdirSync(join(cache, side.config.providerCacheKey({ providerName: "cliproxyapi", baseUrl: "http://127.0.0.1:9/v1" })), { recursive: true });
    writeFileSync(join(cache, side.config.providerCacheKey({ providerName: "cliproxyapi", baseUrl: "http://127.0.0.1:9/v1" }), "cpa-models.json"), JSON.stringify({ fetchedAt, data: CPA_MODELS }));
    if (options.snapshot) writeFileSync(join(cache, "models-dev-api.json"), JSON.stringify({ fetchedAt, data: options.snapshot }));
    const bundledModelsDevPath = join(home, "bundled.json");
    if (options.bundled !== "unreadable") writeFileSync(bundledModelsDevPath, JSON.stringify(options.bundled ?? BUNDLED_CATALOG));
    const snapshot = await new side.catalog.ProviderCatalog({ config, gpt56ContextWindow: "full", bundledModelsDevPath }).load();
    return { snapshot, fetchedAt, byId: (id: string) => snapshot.built.models.find(model => model.id === id)! };
  } finally {
    if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
  }
}

test("reported failure: a model newer than the models.dev snapshot gets the installed catalog's metadata instead of the defaults", async () => {
  const before = await loadCatalog(baseline, { snapshot: OLD_SNAPSHOT });
  assert.deepEqual(before.snapshot.built.stats.unmatchedModelIds, ["bts/gpt-6.3-astra", "gpt-6.3-astra", "mystery-model"]);
  assert.deepEqual([before.byId("gpt-6.3-astra").contextWindow, before.byId("gpt-6.3-astra").maxTokens, before.byId("gpt-6.3-astra").cost],
    [272_000, 16_384, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }], "upstream 0.16.40: the defaults, although the package bundles the model");

  const { snapshot, byId, fetchedAt } = await loadCatalog(patched, { snapshot: OLD_SNAPSHOT });
  const astra = byId("gpt-6.3-astra");
  assert.equal(astra.contextWindow, 1_050_000);
  assert.equal(astra.maxTokens, 128_000);
  assert.deepEqual(astra.input, ["text", "image"]);
  assert.deepEqual((astra.cost as { input: number; output: number }).input, 8);
  assert.equal(astra.api, "openai-responses");
  assert.deepEqual({ ...byId("bts/gpt-6.3-astra"), id: astra.id }, astra, "the routing-prefixed id resolves the same bundled entry and keeps its id");
  assert.deepEqual(snapshot.bundledModelIds, ["bts/gpt-6.3-astra", "gpt-6.3-astra"]);
  assert.deepEqual(snapshot.built.stats.unmatchedModelIds, ["mystery-model"]);
  assert.deepEqual([snapshot.built.stats.total, snapshot.built.stats.enriched, snapshot.built.stats.unmatched], [4, 3, 1]);
  assert.equal(Object.values(snapshot.built.stats.matchMethods).reduce((sum, count) => sum + count, 0), 3, "match methods count every enriched model once");
  // The snapshot stays authoritative for what it knows; unknown models keep the upstream defaults.
  assert.deepEqual(byId("gpt-6.2-astra"), before.byId("gpt-6.2-astra"), "a model the snapshot matches builds exactly as upstream (not from the bundled 999000)");
  assert.equal(byId("gpt-6.2-astra").contextWindow, 1_050_000);
  assert.deepEqual(byId("mystery-model"), before.byId("mystery-model"));
  assert.equal(snapshot.metadataSource, "cache");
  assert.deepEqual((globalThis as Record<symbol, unknown>)[patched.catalog.METADATA_STATE_KEY!], {
    providerName: "cliproxyapi", metadataSource: "cache", metadataUpdatedAt: fetchedAt,
    unmatchedModelIds: ["mystery-model"], bundledModelIds: ["bts/gpt-6.3-astra", "gpt-6.3-astra"], fallbackMaxTokens: 16_384,
  }, "the state src/metadata.ts reads");
  assert.equal(byId("mystery-model").maxTokens, 16_384, "the published fallback output limit is the one an unmatched model is registered with");
  assert.equal(patched.catalog.METADATA_STATE_KEY, Symbol.for("pi-cliproxyapi-bundle.metadata-state"));
});

test("the fill changes nothing without a snapshot, with metadata disabled, with an unreadable bundled catalog, or when the snapshot knows every model", async () => {
  // What the same (overlaid) provider builds from one catalog alone.
  const single = (catalog: Record<string, unknown>) => patched.build(CPA_MODELS, catalog, {}, "full", {}, "openrouter");
  const noSnapshot = await loadCatalog(patched, {});
  assert.equal(noSnapshot.snapshot.metadataSource, "bundled");
  assert.deepEqual(noSnapshot.snapshot.bundledModelIds, [], "the bundled catalog is already the source");
  assert.equal(noSnapshot.byId("gpt-6.2-astra").contextWindow, 999_000);
  assert.deepEqual(noSnapshot.snapshot.built, single(BUNDLED_CATALOG));

  const disabled = await loadCatalog(patched, { snapshot: OLD_SNAPSHOT, modelsDevEnabled: false });
  assert.equal(disabled.snapshot.metadataSource, "disabled");
  assert.deepEqual(disabled.snapshot.built, single({}), "every model on the provider defaults, as upstream");
  assert.deepEqual(disabled.snapshot.bundledModelIds, []);

  const unreadable = await loadCatalog(patched, { snapshot: OLD_SNAPSHOT, bundled: "unreadable" });
  assert.deepEqual(unreadable.snapshot.built, single(OLD_SNAPSHOT), "the snapshot-only result, no error");
  assert.deepEqual(unreadable.snapshot.bundledModelIds, []);

  const fresh = { ...OLD_SNAPSHOT, "openai/gpt-6.3-astra": GPT("gpt-6.3-astra", 700_000) };
  const known = await loadCatalog(patched, { snapshot: fresh });
  assert.equal(known.byId("gpt-6.3-astra").contextWindow, 700_000, "the snapshot's own entry wins over the bundled one");
  assert.deepEqual(known.snapshot.bundledModelIds, []);
  assert.deepEqual(known.snapshot.built, single(fresh));
});

test("fillUnmatchedFromBundled builds only the unmatched models again and leaves a result with nothing to fill untouched", () => {
  const fill = patched.catalog.fillUnmatchedFromBundled!;
  const snapshotBuilt = patched.build(CPA_MODELS, OLD_SNAPSHOT, {}, "full", {}, "openrouter");
  const asked: string[][] = [];
  const result = fill(snapshotBuilt, CPA_MODELS, (models) => { asked.push(models.map(model => model.id)); return patched.build(models, BUNDLED_CATALOG, {}, "full", {}, "openrouter"); });
  assert.deepEqual(asked, [["bts/gpt-6.3-astra", "gpt-6.3-astra", "mystery-model"]], "matched models are not rebuilt");
  assert.deepEqual(result.bundledModelIds, ["bts/gpt-6.3-astra", "gpt-6.3-astra"]);
  assert.deepEqual(result.built.models.map(model => model.id), CPA_MODELS.map(model => model.id), "order is kept");
  assert.notEqual(result.built, snapshotBuilt, "the input result is not mutated");
  assert.deepEqual(snapshotBuilt.stats.unmatchedModelIds, ["bts/gpt-6.3-astra", "gpt-6.3-astra", "mystery-model"]);

  const nothing = fill(snapshotBuilt, CPA_MODELS, (models) => patched.build(models, {}, {}, "full", {}, "openrouter"));
  assert.equal(nothing.built, snapshotBuilt);
  assert.deepEqual(nothing.bundledModelIds, []);
  const complete = patched.build([CPA_MODELS[1]!], OLD_SNAPSHOT, {}, "full", {}, "openrouter");
  assert.equal(fill(complete, [CPA_MODELS[1]!], () => { throw new Error("not called"); }).built, complete);
});

test("the generated copy is reused, replaces only the listed file, and old copies are removed after a day", () => {
  const target = join(root, "reuse");
  const first = prepareProviderOverlay({ providerDir, targetRoot: target });
  assert.equal(first.status, "applied");
  const dir = (first as { dir: string }).dir;
  const stamp = statSync(join(dir, ".overlay.json")).mtimeMs;
  assert.deepEqual(prepareProviderOverlay({ providerDir, targetRoot: target }), first);
  assert.equal(statSync(join(dir, ".overlay.json")).mtimeMs, stamp, "not rebuilt");
  for (const file of Object.keys(readOverlayManifest().files)) {
    assert.deepEqual(readFileSync(join(dir, file)), readFileSync(join(packageDir, "overlay", "pi-cliproxyapi-provider", file)), file);
  }
  for (const file of ["src/model-api.ts", "src/cache.ts", "src/models-dev.ts", "src/runtime.ts", "src/commands.ts", "extensions/index.ts", "data/models-dev-fallback.json", "LICENSE", "package.json"]) {
    assert.ok(readFileSync(join(dir, file)).equals(readFileSync(join(providerDir, file))), `${file} is the installed copy`);
  }

  const stale = join(target, "0.0.1-old"), fresh = join(target, "0.0.2-recent");
  mkdirSync(stale); mkdirSync(fresh);
  const old = new Date(Date.now() - 2 * 86_400_000);
  utimesSync(stale, old, old);
  rmSync(join(dir, ".overlay.json"));
  assert.equal(prepareProviderOverlay({ providerDir, targetRoot: target }).status, "applied", "a copy without its stamp is rebuilt");
  assert.equal(existsSync(stale), false);
  assert.equal(existsSync(fresh), true, "a copy a running Pi may still use is kept");
});

test("the overlay files typecheck against the package they are copied into", { timeout: 120_000 }, () => {
  // The production location (<bundle>/.provider-overlay), where the provider's Pi peers resolve.
  const production = prepareProviderOverlay({ providerDir });
  assert.equal(production.status, "applied", JSON.stringify(production));
  const copy = (production as { dir: string }).dir;
  const tsc = join(packageDir, "node_modules", "typescript", "bin", "tsc");
  const result = spawnSync(process.execPath, [tsc, "--ignoreConfig", "--noEmit", "--strict", "--target", "ES2023", "--module", "NodeNext",
    "--moduleResolution", "NodeNext", "--allowImportingTsExtensions", "--verbatimModuleSyntax", "--erasableSyntaxOnly", "--skipLibCheck",
    "--types", "node", "--typeRoots", join(packageDir, "node_modules", "@types"),
    ...Object.keys(readOverlayManifest().files).map(file => join(copy, file)), join(copy, "src", "runtime.ts"),
    join(copy, "src", "commands.ts"), join(copy, "src", "model-ui.ts"), join(copy, "extensions", "index.ts")], { cwd: packageDir, encoding: "utf8" });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
});
