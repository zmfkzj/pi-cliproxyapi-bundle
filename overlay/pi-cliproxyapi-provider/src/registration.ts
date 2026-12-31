// pi-cliproxyapi-bundle overlay of pi-cliproxyapi-provider src/registration.ts (MIT, Copyright (c) 2026 Richard Hao,
// github.com/0xRichardH/pi-cliproxyapi-provider). Changes: measured prompt-cache lifetimes, verified Responses tool
// compatibility and verified Claude per-message effort in normalizeProviderModels; see overlay/README.md for provenance, guard and update procedure.
import type { ModelPromptCache, RefreshModelsContext } from "@earendil-works/pi-ai";
import type { ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { CpaProviderConfig } from "./types.ts";
import type { ProviderModelConfigLike } from "./types.ts";

export interface ProviderRegistration {
  providerName: string;
  config: ProviderConfig;
}

/**
 * The base URL an `anthropic-messages` model must carry.
 *
 * Pi's Anthropic driver builds its endpoint as `<baseUrl>/v1/messages`, while
 * the provider base URL points at CLIProxyAPI's OpenAI-compatible root, which
 * conventionally ends in `/v1` (model discovery is `<baseUrl>/models`). Reusing
 * it verbatim would request `/v1/v1/messages` and get a 404, so Claude models
 * publish a model-level base URL with that one trailing `/v1` removed.
 */
export function anthropicBaseUrl(providerBaseUrl: string): string {
  return providerBaseUrl.replace(/\/+$/u, "").replace(/\/v1$/u, "");
}

// --- pi-cliproxyapi-bundle overlay: measured prompt-cache lifetimes (begin) ---
/**
 * Prompt-cache lifetimes (seconds per retention tier) of models whose CLIProxyAPI cache behaviour was measured, by the
 * model ID's last `/` segment, so that routing-prefixed IDs (`bts/gemini-4-neon-xhigh`) share them. Pi's CacheWarmer
 * refreshes a main session's cache only for models with a `promptCache` lifetime (Pi schedules the refresh at 90% of it).
 *
 * Gemini 4 Neon on CLIProxyAPI caches implicitly, with no documented lifetime. Measured from local Pi sessions on
 * 2026-11-28 (consecutive requests of the same model, cache read of the second request against the first one's prompt):
 * `gemini-4-neon-xhigh` reused the cache in 85 of 88 gaps of 30-45 minutes and in none of 4 gaps of 45-50 minutes;
 * `gemini-4-neon-high` reused it up to 57.5 minutes with misses from 40.3 minutes. 2400 s (40 minutes) is that estimate,
 * not a provider guarantee; whether a one-token replay renews Gemini's implicit cache is not established.
 * `models.json` `modelOverrides[...].promptCache` still overrides it per model.
 */
export const MEASURED_PROMPT_CACHE: Readonly<Record<string, ModelPromptCache>> = Object.freeze({
  "gemini-4-neon-high": { short: 2400, long: 2400 },
  "gemini-4-neon-xhigh": { short: 2400, long: 2400 },
});

/** The measured lifetime for `id` (exact last segment, case-insensitive); undefined for every other model. */
export function measuredPromptCache(id: string): ModelPromptCache | undefined {
  const name = id.slice(id.lastIndexOf("/") + 1).toLowerCase();
  const cache = Object.hasOwn(MEASURED_PROMPT_CACHE, name) ? MEASURED_PROMPT_CACHE[name] : undefined;
  return cache ? { ...cache } : undefined;
}

export type NormalizedProviderModel = ProviderModelConfigLike & { promptCache?: ModelPromptCache };

/** `{ promptCache }` for a model with its own or a measured lifetime, else nothing (the key stays absent). */
function promptCacheOf(model: ProviderModelConfigLike): { promptCache?: ModelPromptCache } {
  const promptCache = (model as NormalizedProviderModel).promptCache ?? measuredPromptCache(model.id);
  return promptCache ? { promptCache } : {};
}
// --- pi-cliproxyapi-bundle overlay (end) ---

// pi-cliproxyapi-bundle overlay: verified with a second developer additional_tools item on CLIProxyAPI /responses.
// Match the full ID: a credential-prefixed route can reach a different backend.
const ANCHORED_TOOL_MODELS = new Set(["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra"]);

export function supportsAnchoredTools(model: Pick<ProviderModelConfigLike, "id" | "api">): boolean {
  return model.api === "openai-responses" && ANCHORED_TOOL_MODELS.has(model.id);
}

// pi-cliproxyapi-bundle overlay: verified on CLIProxyAPI 8.1.35 /v1/messages (2026-12-25): effort-only system messages
// are accepted and an effort change keeps the prompt cache. Full IDs only, for the same reason as above.
const MID_CONVO_EFFORT_MODELS = new Set([
  "claude-opus-5-6", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-6", "claude-sonnet-5-5",
  "claude-haiku-5-5", "claude-fable-5-2", "claude-fable-5-1",
].flatMap((id) => [id, `bts/${id}`]));

export function supportsMidConvoEffort(model: Pick<ProviderModelConfigLike, "id" | "api">): boolean {
  return model.api === "anthropic-messages" && MID_CONVO_EFFORT_MODELS.has(model.id);
}

function compatWithoutGrammarTools(
  compat: ProviderModelConfigLike["compat"],
): ProviderModelConfigLike["compat"] {
  if (!compat || !("supportsOpenAIGrammarTools" in compat)) return compat;
  const rest = { ...compat };
  delete rest.supportsOpenAIGrammarTools;
  return rest;
}

export function normalizeProviderModels(
  models: ProviderModelConfigLike[],
  providerBaseUrl?: string,
  grammarToolModels?: readonly string[],
): NormalizedProviderModel[] {
  const grammarRoutes = new Set(grammarToolModels ?? []);
  return models.map((model) => ({
    ...model,
    // pi-cliproxyapi-bundle overlay: a measured prompt-cache lifetime, unless the model already carries one.
    ...promptCacheOf(model),
    // CLIProxyAPI accepts OpenAI-compatible function tools for both Chat
    // Completions and Responses models, but Pi's strict all-properties-required
    // rewrite destroys optional argument semantics for multi-mode extension
    // tools. Keep each model's API selection and disable only that rewrite.
    compat: {
      // pi-cliproxyapi-bundle overlay: defaults only; keep explicit model compat and Pi's models.json overrides.
      ...(supportsAnchoredTools(model)
        ? { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true }
        : {}),
      ...(supportsMidConvoEffort(model) ? { supportsMidConvoEffort: true } : {}),
      ...compatWithoutGrammarTools(model.compat),
      supportsStrictMode: false,
      // Anthropic Messages models use the same adaptive thinking path pi uses
      // for anthropic/* models.
      //
      // pi-cliproxyapi-bundle overlay: upstream never sets
      // `supportsMidConvoEffort`, because older CLIProxyAPI versions reject
      // per-message `output_config` (`Extra inputs are not permitted`). The
      // verified models above get it. For every other Claude model effort rides
      // on the top-level `output_config`, which is part of the cached prompt,
      // so changing it there rebuilds the whole prompt cache.
      ...(model.api === "anthropic-messages"
        ? { forceAdaptiveThinking: true }
        : {}),
      ...(model.api === "openai-responses" && grammarRoutes.has(model.id)
        ? { supportsOpenAIGrammarTools: true }
        : {}),
    },
    ...(providerBaseUrl && model.api === "anthropic-messages"
      ? { baseUrl: anthropicBaseUrl(providerBaseUrl) }
      : {}),
  }));
}

export function buildProviderRegistration(
  config: CpaProviderConfig,
  models: ProviderModelConfigLike[],
  refreshModels?: (context: RefreshModelsContext) => Promise<ProviderModelConfig[]>,
): ProviderRegistration {
  return {
    providerName: config.providerName,
    config: {
      name: `CLIProxyAPI (${config.providerName})`,
      baseUrl: config.baseUrl,
      api: "openai-completions",
      apiKey: config.authRequired ? config.apiKey ?? "$CLIPROXYAPI_API_KEY" : "cliproxyapi-no-auth",
      authHeader: config.authRequired && config.authHeader,
      headers: Object.keys(config.headers).length > 0 ? config.headers : undefined,
      models: normalizeProviderModels(models, config.baseUrl, config.grammarToolModels),
      refreshModels,
    },
  };
}
