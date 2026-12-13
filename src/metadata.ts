// Model metadata state of the bundled provider, for the bundle's own code: the warning when the active model is
// registered with fallback limits, and the `/cliproxyapi-bundle doctor` item.
//
// The state is published by the source overlay of the provider's src/catalog.ts (overlay/README.md, "bundled catalog
// for models the snapshot does not know") under a `Symbol.for` key on `globalThis`: the bundle and the generated
// provider copy are separate modules, and the bundle must not import the provider (a separate install may be the one
// that is loaded, or the overlay may be skipped). Without that overlay nothing is published and nothing here reports.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { DependencyItem } from "./dependencies.ts";

/** The same key as METADATA_STATE_KEY in overlay/pi-cliproxyapi-provider/src/catalog.ts. */
export const METADATA_STATE_KEY = Symbol.for("pi-cliproxyapi-bundle.metadata-state");

export interface MetadataState {
  providerName: string;
  metadataSource: "cache" | "bundled" | "disabled";
  /** When the persistent models.dev snapshot was fetched (ms); absent for the bundled catalog. */
  metadataUpdatedAt?: number;
  /** Models neither the snapshot nor the bundled catalog describes: registered with the fallback limits and price 0. */
  unmatchedModelIds: string[];
  /** Models the snapshot does not know, described by the package's bundled catalog. */
  bundledModelIds: string[];
  /** The output limit an unmatched model is registered with; a model whose limits the user set no longer has it. */
  fallbackMaxTokens: number;
}

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === "string");

/** The published state, or undefined when the overlay did not publish one (or published something else). */
export function readMetadataState(scope: object = globalThis): MetadataState | undefined {
  const value = (scope as Record<symbol, unknown>)[METADATA_STATE_KEY] as Partial<MetadataState> | undefined;
  if (!value || typeof value !== "object" || typeof value.providerName !== "string") return undefined;
  if (!strings(value.unmatchedModelIds) || !strings(value.bundledModelIds)) return undefined;
  if (typeof value.fallbackMaxTokens !== "number" || !Number.isFinite(value.fallbackMaxTokens)) return undefined;
  if (value.metadataSource !== "cache" && value.metadataSource !== "bundled" && value.metadataSource !== "disabled") return undefined;
  return value as MetadataState;
}

export interface ActiveModel { provider?: string; id?: string; contextWindow?: number; maxTokens?: number }

const count = (value: number | undefined) => typeof value === "number" && Number.isFinite(value) ? value.toLocaleString("en-US") : "unknown";

/**
 * The warning for an active model that has no models.dev metadata and still runs on the provider's fallback limits, or
 * undefined when the model is described, is not this provider's, or has limits the user set. Such a model is registered
 * with the fallback limits and price 0: Pi cuts responses short once a session reaches the registered context window,
 * and its usage is recorded as free.
 *
 * A model whose limits were set by hand (the provider's or Pi's `modelOverrides`, e.g. a CLIProxyAPI alias such as
 * `claude-opus-5-5-high`) is unmatched as well, but its output limit is no longer the fallback one: it is not warned
 * about, since the registered limits are the user's choice.
 */
export function fallbackLimitsNotice(state: MetadataState | undefined, model: ActiveModel | undefined): string | undefined {
  if (!state || !model?.id || model.provider !== state.providerName) return undefined;
  if (state.metadataSource === "disabled" || !state.unmatchedModelIds.includes(model.id)) return undefined;
  if (model.maxTokens !== undefined && model.maxTokens !== state.fallbackMaxTokens) return undefined;
  return `${state.providerName}/${model.id} has no models.dev metadata: it is registered with fallback limits `
    + `(context ${count(model.contextWindow)}, output ${count(model.maxTokens)} tokens, price 0). `
    + "Pi shortens responses as a session nears that context size and records the usage as free. "
    + "Run /cliproxyapi refresh metadata; if the model stays unmatched, map it with /cliproxyapi aliases "
    + "or set its limits in modelOverrides.";
}

interface NoticeContext { hasUI?: boolean; ui?: { notify(message: string, level?: "info" | "warning" | "error"): void } }

/**
 * Warn once per model (per extension instance) when the session's active model is on fallback limits: at session start
 * and whenever the model changes. Without a UI (print, JSON or RPC runs) the warning goes to stderr.
 */
export function registerMetadataNotice(pi: Pick<ExtensionAPI, "on">, options: { scope?: object; warn?: (message: string) => void } = {}): void {
  const warned = new Set<string>();
  const check = (model: ActiveModel | undefined, ctx: NoticeContext) => {
    const message = fallbackLimitsNotice(readMetadataState(options.scope), model);
    if (!message || !model?.id || warned.has(model.id)) return;
    warned.add(model.id);
    if (ctx.hasUI && ctx.ui) ctx.ui.notify(message, "warning");
    else (options.warn ?? console.warn)(`[pi-cliproxyapi-bundle] ${message}`);
  };
  pi.on("session_start", (_event, ctx) => check(ctx.model, ctx));
  pi.on("model_select", (event, ctx) => check(event.model, ctx));
}

function age(fetchedAt: number, now: number): string {
  const days = Math.floor(Math.max(0, now - fetchedAt) / 86_400_000);
  return days >= 1 ? `${days} day${days === 1 ? "" : "s"} old` : "less than a day old";
}

const sample = (ids: string[], limit = 8) => `${ids.slice(0, limit).join(", ")}${ids.length > limit ? `, and ${ids.length - limit} more` : ""}`;

/**
 * The doctor item for the loaded provider's model metadata. A warning (optional: nothing is broken) when the snapshot is
 * older than the installed catalog knows models for, with the refresh command; otherwise ok, with the number of models
 * left on fallback limits. Undefined when no state was published.
 */
export function metadataItem(state: MetadataState | undefined, now = Date.now()): DependencyItem | undefined {
  if (!state) return undefined;
  const name = "model metadata";
  if (state.metadataSource === "disabled") return { name, status: "ok", detail: "models.dev metadata is disabled (modelsDevEnabled false); every model uses the provider defaults" };
  const source = state.metadataSource === "cache"
    ? `the models.dev snapshot${state.metadataUpdatedAt !== undefined ? ` (${age(state.metadataUpdatedAt, now)})` : ""}`
    : "the installed catalog (no models.dev snapshot yet)";
  const unmatched = state.unmatchedModelIds.length
    ? `; ${state.unmatchedModelIds.length} model${state.unmatchedModelIds.length === 1 ? " without metadata uses" : "s without metadata use"} fallback limits and price 0 unless overridden (list: /cliproxyapi aliases)`
    : "";
  if (state.bundledModelIds.length) {
    return { name, status: "warn", optional: true,
      detail: `${source} does not know ${state.bundledModelIds.length} model${state.bundledModelIds.length === 1 ? "" : "s"} `
        + `(${sample(state.bundledModelIds)}); the installed catalog describes them${unmatched}`,
      action: "Run /cliproxyapi refresh metadata to renew the snapshot" };
  }
  return { name, status: "ok", detail: `metadata from ${source}${unmatched}` };
}
