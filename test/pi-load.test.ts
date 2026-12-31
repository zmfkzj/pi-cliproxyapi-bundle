// Real loading: Pi's resource loader loads this package (and through it pi-cliproxyapi-provider from node_modules) in an
// isolated home and agent directory. A local stand-in for CLIProxyAPI serves model IDs, limits and capabilities
// with a dummy key, so the provider registers models without any real credential or inference request.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import { PACKAGE_NAME } from "../src/index.ts";
import { assertDiscovery, type DiscoveryRequest, isolateProvider } from "./helpers/offline-provider.ts";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CATALOG = { object: "list", data: [
  { id: "gpt-6-astra", object: "model", owned_by: "openai" },
  ...["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "team/gpt-6.3-astra"].map(id => ({ id, object: "model", owned_by: "openai" })),
  { id: "claude-opus-4-6", object: "model", owned_by: "anthropic" },
  { id: "fake-model", object: "model", owned_by: "local" },
  { id: "claude-opus-5-5", object: "model", owned_by: "anthropic" },
  { id: "bts/claude-opus-5-5", object: "model", owned_by: "anthropic" },
  { id: "gemini-4-neon-xhigh", object: "model", owned_by: "google" },
  { id: "bts/gemini-4-neon-high", object: "model", owned_by: "google" },
  { id: "gemini-3-flash", object: "model", owned_by: "google" },
] };

async function start(t: TestContext, options: { separateInstall?: boolean; loadSeparate?: boolean; bundled?: string; config?: Record<string, unknown>;
  auth?: Record<string, unknown>; envKey?: false; modelsJson?: Record<string, unknown>; fullContext?: boolean;
  /** A persistent models.dev snapshot (`~/.cache/pi-cliproxyapi-provider/models-dev-api.json`) present before the provider starts. */
  snapshot?: { fetchedAt: number; data: Record<string, unknown> } } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi cliproxyapi it "));
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  if (options.separateInstall) writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [`npm:${PACKAGE_NAME}`] }));
  if (options.fullContext) writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ [PACKAGE_NAME]: { gpt56ContextWindow: "full" } }));
  if (options.auth) writeFileSync(join(agentDir, "auth.json"), JSON.stringify(options.auth), { mode: 0o600 });
  if (options.modelsJson) writeFileSync(join(agentDir, "models.json"), JSON.stringify(options.modelsJson));
  const requests: DiscoveryRequest[] = [];
  const discovery = new Map<string, unknown>([
    ["/v1/models", CATALOG],
    ["/v1beta/models", { models: [
      { name: "models/gpt-6.3-astra", inputTokenLimit: 272_000, outputTokenLimit: 48_000 },
      { name: "models/claude-opus-5-5", inputTokenLimit: 200_000 },
      { name: "models/bts/claude-opus-5-5", inputTokenLimit: 200_000 },
      { name: "models/gemini-3-flash", inputTokenLimit: 256_000 },
    ] }],
    ["/v1/models?client_version=pi", { models: [{ slug: "gpt-6.3-astra", supported_reasoning_levels: ["low", "high"] }] }],
  ]);
  const server: Server = createServer((request, response) => {
    const url = request.url ?? "";
    requests.push({ url, method: request.method, auth: request.headers.authorization });
    if (!discovery.has(url)) { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(discovery.get(url)));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  const restore = isolateProvider(t, root, agentDir, `http://127.0.0.1:${port}/v1`, options.bundled ?? "auto");
  if (options.envKey === false) delete process.env.CLIPROXYAPI_API_KEY; // restored by restore()
  if (options.snapshot) {
    mkdirSync(join(root, ".cache", "pi-cliproxyapi-provider"), { recursive: true });
    writeFileSync(join(root, ".cache", "pi-cliproxyapi-provider", "models-dev-api.json"), JSON.stringify(options.snapshot));
  }
  if (options.config) {
    mkdirSync(join(root, ".pi", "agent", "pi-cliproxyapi-provider"), { recursive: true });
    writeFileSync(join(root, ".pi", "agent", "pi-cliproxyapi-provider", "config.json"), JSON.stringify(options.config));
  }
  let session: AgentSession | undefined;
  t.after(async () => {
    try {
      await session?.abort();
      await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      session?.dispose();
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
      rmSync(root, { recursive: true, force: true });
      restore();
    }
  });
  const settingsManager = SettingsManager.inMemory({});
  // loadSeparate: also load the provider package itself, as Pi does for the separate `npm:` install in the settings.
  const providerDir = dirname(fileURLToPath(import.meta.resolve(`${PACKAGE_NAME}/package.json`)));
  const paths = [packageDir, ...(options.loadSeparate ? [providerDir] : [])];
  const loader = new DefaultResourceLoader({ cwd: root, agentDir, settingsManager, additionalExtensionPaths: paths, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
  await loader.reload();
  ({ session } = await createAgentSession({ cwd: root, agentDir, resourceLoader: loader, settingsManager, sessionManager: SessionManager.inMemory(root) }));
  const errors: string[] = [];
  await session.bindExtensions({ onError: error => errors.push(String((error as { error?: unknown }).error ?? error)) });
  const discover = async (provider: string) => {
    const result = await session!.modelRuntime.refresh({ providers: [provider], allowNetwork: true, force: true });
    assert.deepEqual([...result.errors.entries()].map(([id, error]) => `${id}: ${String(error)}`), []);
  };
  return { loader, session, errors, requests, discover, port, root };
}

const commandNames = (session: AgentSession) => session.extensionRunner.getRegisteredCommands().map(command => command.invocationName);

test("the provider loads through the bundle, discovers cpa models and routes them per model family", { timeout: 60_000 }, async (t) => {
  const h = await start(t);
  assert.deepEqual(h.loader.getExtensions().errors, []);
  assert.deepEqual(h.errors, []);
  assert.deepEqual(commandNames(h.session).sort(), ["cliproxyapi", "cliproxyapi-bundle"], "the provider's /cliproxyapi and the bundle's own command, unsuffixed");
  const upstream = h.session.extensionRunner.getRegisteredCommands().find(command => command.name === "cliproxyapi");
  assert.match(upstream?.description ?? "", /Configure, refresh, and inspect the CLIProxyAPI provider/);
  await h.discover("cpa");
  const origin = `http://127.0.0.1:${h.port}`;
  const route = (id: string) => { const model = h.session.modelRuntime.getModel("cpa", id); assert.ok(model, `cpa/${id}`); return [model.api, model.baseUrl]; };
  assert.deepEqual(route("gpt-6-astra"), ["openai-responses", `${origin}/v1`]);
  assert.deepEqual(route("claude-opus-4-6"), ["anthropic-messages", origin], "Anthropic Messages appends /v1/messages itself");
  assert.deepEqual(route("fake-model"), ["openai-completions", `${origin}/v1`]);
  assert.equal(h.session.modelRuntime.getModel("cpa", "gpt-6-astra")?.contextWindow, 272_000, "canonical Codex context window by default");
  assertDiscovery(h.requests);
  assert.equal(h.session.modelRuntime.getModel("cliproxyapi", "gpt-6-astra"), undefined, "the former provider id is not used by default");
});

test("through the source overlay, a routing-prefixed Claude id registers the Anthropic metadata and thinking levels", { timeout: 60_000 }, async (t) => {
  const h = await start(t);
  assert.deepEqual(h.errors, []);
  await h.discover("cpa");
  const routed = h.session.modelRuntime.getModel("cpa", "bts/claude-opus-5-5");
  const plain = h.session.modelRuntime.getModel("cpa", "claude-opus-5-5");
  assert.ok(routed && plain);
  assert.equal(routed.id, "bts/claude-opus-5-5");
  assert.equal(routed.reasoning, true);
  assert.equal(routed.api, "anthropic-messages");
  assert.deepEqual(routed.thinkingLevelMap, plain.thinkingLevelMap);
  assert.ok(routed.thinkingLevelMap?.high, "high effort is available");
  for (const key of ["input", "cost", "contextWindow", "maxTokens", "baseUrl", "compat"] as const) assert.deepEqual(routed[key], plain[key], key);
  const text = await doctor(h);
  assert.match(text, /\[ok\] provider source overlay: pi-cliproxyapi-provider \d+\.\d+\.\d+ with src\/matching\.ts, src\/registration\.ts, src\/catalog\.ts, src\/codex-compat\.ts, src\/provider\.ts from overlay\//);
  assert.match(text, /\[ok\] model metadata: metadata from the installed catalog \(no models\.dev snapshot yet\); \d+ models? without metadata uses? fallback limits/);
});

test("through the source overlay, a model newer than the models.dev snapshot registers the installed catalog's metadata, and an unmatched active model is warned about", { timeout: 60_000 }, async (t) => {
  // A snapshot that predates the GPT models, with recognizable Claude and Gemini windows.
  const fetchedAt = Date.now() - 20 * 86_400_000;
  const snapshot = { fetchedAt, data: {
    "google/gemini-3-flash": { id: "google/gemini-3-flash", sourceProvider: "google", limit: { context: 1_048_576 } },
    "anthropic/claude-opus-5-5": { id: "anthropic/claude-opus-5-5", sourceProvider: "anthropic", name: "Claude Opus 5.5", reasoning: true,
    modalities: { input: ["text", "image"], output: ["text"] }, limit: { context: 123_456, output: 64_000 }, cost: { input: 4, output: 20 } } } };
  const warnings: string[] = [];
  const warn = t.mock.method(console, "warn", (message: unknown) => { warnings.push(String(message)); });
  t.after(() => warn.mock.restore());
  const h = await start(t, { snapshot, fullContext: true });
  assert.deepEqual(h.errors, []);
  await h.discover("cpa");
  const model = (id: string) => { const found = h.session.modelRuntime.getModel("cpa", id); assert.ok(found, `cpa/${id}`); return found; };
  assert.equal(model("claude-opus-5-5").contextWindow, 123_456, "the snapshot stays authoritative for the models it knows");
  assert.equal(model("bts/claude-opus-5-5").contextWindow, 123_456);
  assert.equal(model("gemini-3-flash").contextWindow, 1_048_576);
  const astra = model("gpt-6-astra");
  assert.equal(astra.reasoning, true, "described by the installed catalog, not left on the defaults");
  assert.equal(astra.maxTokens, 128_000);
  assert.ok(astra.cost.input > 0, "priced");
  const limited = model("gpt-6.3-astra");
  assert.ok(limited.cost.input > 0, "the bundled catalog fills missing metadata");
  assert.equal(limited.contextWindow, 1_050_000, "full uses the bundled models.dev context over the proxy's 272k");
  assert.equal(limited.maxTokens, 48_000, "the fill preserves the proxy's output limit");
  assert.equal(limited.thinkingLevelMap?.high, "high");
  assert.equal(limited.thinkingLevelMap?.medium, null, "the proxy did not advertise medium effort");
  assert.equal(model("claude-opus-4-6").reasoning, true);
  assert.deepEqual([model("fake-model").maxTokens, model("fake-model").cost.input], [16_384, 0], "unknown to both: the upstream defaults");
  const text = await doctor(h);
  assert.match(text, /\[warn\] model metadata \(optional\): the models\.dev snapshot \(20 days old\) does not know \d+ models \([^)]*gpt-6-astra[^)]*\); the installed catalog describes them; \d+ models? without metadata/);
  assert.match(text, /Run \/cliproxyapi refresh metadata to renew the snapshot/);

  // The active model: no warning for a described one, one warning for a model on fallback limits.
  await h.session.setModel(astra);
  assert.deepEqual(warnings.filter(message => message.includes("no models.dev metadata")), []);
  await h.session.setModel(model("fake-model"));
  await h.session.setModel(astra);
  await h.session.setModel(model("fake-model"));
  const shown = warnings.filter(message => message.includes("no models.dev metadata"));
  assert.equal(shown.length, 1, JSON.stringify(warnings));
  assert.match(shown[0]!, /^\[pi-cliproxyapi-bundle\] cpa\/fake-model has no models\.dev metadata: it is registered with fallback limits \(context 128,000, output 16,384 tokens, price 0\)/);
});

test("through the source overlay, the measured Gemini 4 Neon models carry a 2400 s promptCache after discovery; Claude, GPT and other models carry none", { timeout: 60_000 }, async (t) => {
  const h = await start(t);
  assert.deepEqual(h.errors, []);
  await h.discover("cpa");
  const model = (id: string) => { const found = h.session.modelRuntime.getModel("cpa", id); assert.ok(found, `cpa/${id}`); return found; };
  assert.deepEqual(model("gemini-4-neon-xhigh").promptCache, { short: 2400, long: 2400 });
  assert.deepEqual(model("bts/gemini-4-neon-high").promptCache, { short: 2400, long: 2400 }, "a routing-prefixed id too");
  assert.equal(model("gemini-4-neon-xhigh").api, "openai-completions");
  for (const id of ["gemini-3-flash", "claude-opus-5-5", "bts/claude-opus-5-5", "gpt-6-astra", "fake-model"]) assert.equal(model(id).promptCache, undefined, id);
  assert.deepEqual(model("claude-opus-5-5").compat, { supportsMidConvoEffort: true, supportsStrictMode: false, forceAdaptiveThinking: true }, "verified Claude: per-message effort");
  assert.equal(model("claude-opus-5-5").baseUrl, `http://127.0.0.1:${h.port}`);
  // A second, offline refresh (Pi's refresh of every provider when one registers) keeps it.
  await h.session.modelRuntime.refresh({ providers: ["cpa"], allowNetwork: false });
  assert.deepEqual(model("gemini-4-neon-xhigh").promptCache, { short: 2400, long: 2400 });
});

test("Responses tool compatibility and models.json opt-out survive discovery and offline refresh", { timeout: 60_000 }, async t => {
  const provider = "cliproxyapi";
  const disabled = { supportsMidConvoSystemMessages: false, supportsAdditionalTools: false };
  const h = await start(t, {
    config: { providerName: provider, grammarToolModels: ["gpt-6.3-astra", "fake-model"] },
    modelsJson: { providers: { [provider]: { modelOverrides: { "gpt-6.2-sol": { compat: disabled } } } } },
  });
  const runtime = h.session.modelRuntime;
  const check = () => {
    for (const id of ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol"]) {
      const model = runtime.getModel(provider, id);
      assert.equal(model?.api, "openai-responses", id);
      const flags = id === "gpt-6.2-sol" ? disabled : { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true };
      const grammar = id === "gpt-6.3-astra" ? { supportsOpenAIGrammarTools: true } : {};
      assert.deepEqual(model?.compat, { ...flags, ...grammar, supportsStrictMode: false }, id);
    }
    for (const id of ["gpt-6-astra", "team/gpt-6.3-astra", "fake-model"]) {
      assert.deepEqual(runtime.getModel(provider, id)?.compat, { supportsStrictMode: false }, id);
    }
  };
  await h.discover(provider);
  check();
  const result = await runtime.refresh({ providers: [provider], allowNetwork: false });
  assert.equal(result.errors.size, 0);
  check();
  assert.deepEqual(h.errors, []);
});

test("migration: providerName in the provider's config keeps cliproxyapi/<model> ids", { timeout: 60_000 }, async (t) => {
  const h = await start(t, { config: { providerName: "cliproxyapi" } });
  assert.deepEqual(h.errors, []);
  await h.discover("cliproxyapi");
  assert.equal(h.session.modelRuntime.getModel("cliproxyapi", "gpt-6-astra")?.api, "openai-responses");
  assert.equal(h.session.modelRuntime.getModel("cpa", "gpt-6-astra"), undefined);
});

test("with the package also installed on its own, the bundle loads nothing (no duplicate provider or commands)", { timeout: 60_000 }, async (t) => {
  const h = await start(t, { separateInstall: true });
  assert.deepEqual(h.errors, []);
  assert.deepEqual(commandNames(h.session), ["cliproxyapi-bundle"], "only the maintenance command; the separate install brings /cliproxyapi");
  assert.equal(h.session.modelRuntime.getProviders().some(provider => provider.id === "cpa"), false);
  assert.deepEqual(h.requests, []);
  const text = await doctor(h);
  assert.match(text, /^pi-cliproxyapi-bundle doctor: healthy\n/);
  assert.match(text, /\[ok\] CLIProxyAPI provider: the separate install is active \(.*settings\.json\); the bundled copy is not loaded/);
  assert.match(text, /\[ok\] CLIProxyAPI server: models endpoint reachable at http:\/\/127\.0\.0\.1:\d+, API key accepted/);
  assert.ok(!text.includes("dummy-test-key"), "the key is never shown");
});

test("bundle and separate install loaded together: every command and the provider exist exactly once", { timeout: 60_000 }, async (t) => {
  const h = await start(t, { separateInstall: true, loadSeparate: true });
  assert.deepEqual(h.loader.getExtensions().errors, []);
  assert.deepEqual(h.errors, []);
  assert.deepEqual(commandNames(h.session).sort(), ["cliproxyapi", "cliproxyapi-bundle"]);
  assert.equal(h.session.modelRuntime.getProviders().filter(provider => provider.id === "cpa").length, 1);
  await h.discover("cpa");
  assert.ok(h.session.modelRuntime.getModel("cpa", "fake-model"), "the separate install registers the models");
});

test("PI_CLIPROXYAPI_BUNDLED=off loads no provider but keeps /cliproxyapi-bundle, whose doctor says why", { timeout: 60_000 }, async (t) => {
  const h = await start(t, { bundled: "off" });
  assert.deepEqual(h.errors, []);
  assert.deepEqual(commandNames(h.session), ["cliproxyapi-bundle"]);
  assert.equal(h.session.modelRuntime.getProviders().some(provider => provider.id === "cpa"), false);
  const text = await doctor(h);
  assert.match(text, /^pi-cliproxyapi-bundle doctor: manual action required\n/);
  assert.match(text, /\[manual\] CLIProxyAPI provider: not loaded: PI_CLIPROXYAPI_BUNDLED=off, and no separate install\n {6}-> Unset PI_CLIPROXYAPI_BUNDLED/);
});

// `/cliproxyapi refresh models` (the upstream handler) asks Pi for the key of the configured provider name. Pi lets a
// stored auth.json entry own the provider: an API key login resolves; an OAuth-type entry (the former provider's login)
// or a login stored under another name does not, and CLIPROXYAPI_API_KEY is then not consulted.
const STORED_KEY = "sk-stored-login-0123456789";
const FORMER_OAUTH = { type: "oauth", access: "former-access", refresh: "former-refresh", expires: 1 };
for (const scenario of [
  { title: "a login stored only under cpa", auth: { cpa: { type: "api_key", key: STORED_KEY } }, envKey: false as const,
    doctor: /\[manual\] CLIProxyAPI API key: not set: .*"CPA discovery requires a resolved credential".*API key login only under cpa, which Pi does not use for cliproxyapi\n {6}-> Run \/login cliproxyapi \(API key\)/ },
  { title: "the former provider's OAuth login, even with CLIPROXYAPI_API_KEY set", auth: { cliproxyapi: FORMER_OAUTH },
    doctor: /\[manual\] CLIProxyAPI API key: not resolved: the auth\.json cliproxyapi entry takes precedence over config apiKey and CLIPROXYAPI_API_KEY.*\n {6}-> Run \/login cliproxyapi and enter the CLIProxyAPI API key/ },
  { title: "no login and no CLIPROXYAPI_API_KEY", auth: undefined, envKey: false as const,
    doctor: /\[manual\] CLIProxyAPI API key: not set: \/cliproxyapi refresh models fails with "CPA discovery requires a resolved credential"/ },
]) {
  test(`providerName cliproxyapi with ${scenario.title}: refresh models fails before any request and doctor names the fix`, { timeout: 60_000 }, async (t) => {
    const h = await start(t, { config: { providerName: "cliproxyapi" }, auth: scenario.auth, envKey: scenario.envKey });
    assert.deepEqual(h.errors, []);
    h.requests.length = 0;
    const text = await refreshModels(h);
    assert.match(text, /CPA models: failed \(CPA discovery requires a resolved credential\); retained previous snapshot/);
    assert.match(text, /Registered: 0 models/);
    assert.deepEqual(h.requests, [], "no request without a resolved credential");
    const report = await doctor(h);
    assert.match(report, scenario.doctor);
    for (const secret of [STORED_KEY, "former-access", "former-refresh", "dummy-test-key"]) assert.ok(!report.includes(secret), "no secret in the report");
  });
}

test("providerName cliproxyapi with an API key login under cliproxyapi: refresh models discovers with that key", { timeout: 60_000 }, async (t) => {
  const h = await start(t, { config: { providerName: "cliproxyapi" }, auth: { cliproxyapi: { type: "api_key", key: STORED_KEY } }, envKey: false });
  assert.deepEqual(h.errors, []);
  h.requests.length = 0;
  const text = await refreshModels(h);
  assert.match(text, /CPA models: (updated|unchanged)/);
  assert.doesNotMatch(text, /Registered: 0 models/);
  assertDiscovery(h.requests, STORED_KEY);
  assert.match(await doctor(h), /\[ok\] CLIProxyAPI API key: set \(from auth\.json cliproxyapi login\)/);
});

/** Run the registered `/cliproxyapi-bundle doctor` and return its notification. */
async function doctor(h: Awaited<ReturnType<typeof start>>): Promise<string> {
  const command = h.session.extensionRunner.getRegisteredCommands().find(entry => entry.name === "cliproxyapi-bundle");
  assert.ok(command, "/cliproxyapi-bundle registered");
  const notes: string[] = [];
  await command.handler("doctor", { ui: { notify: (text: string) => notes.push(text), setStatus: () => {} } } as never);
  assert.equal(notes.length, 1);
  return notes[0]!;
}

/** Run the upstream `/cliproxyapi refresh models` handler with Pi's model registry and return its notification. */
async function refreshModels(h: Awaited<ReturnType<typeof start>>): Promise<string> {
  const command = h.session.extensionRunner.getRegisteredCommands().find(entry => entry.name === "cliproxyapi");
  assert.ok(command, "/cliproxyapi registered");
  const notes: string[] = [];
  const { modelRegistry } = h.session.extensionRunner.createCommandContext();
  await command.handler("refresh models", { cwd: h.root, modelRegistry, ui: { notify: (text: string) => notes.push(text) } } as never);
  assert.equal(notes.length, 1);
  return notes[0]!;
}
