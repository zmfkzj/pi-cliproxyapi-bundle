// pi-cliproxyapi-bundle overlay of pi-cliproxyapi-provider src/catalog.ts (MIT, Copyright (c) 2026 Richard Hao,
// github.com/0xRichardH/pi-cliproxyapi-provider). The upstream file is unchanged except for the bundled-catalog fill of
// models the persistent models.dev snapshot does not know and the published metadata state (both marked below); see
// overlay/README.md for provenance, guard and update procedure.
import { cpaModelLimitsCachePath, cpaModelsCachePath, discoveryHeaders, modelsDevCachePath } from "./discovery.ts";
import { readCache, writeCache, type CacheEnvelope } from "./cache.ts";
import {
  fetchCpaModelLimits,
  fetchCpaModels,
  parseCpaModelLimitsCache,
  parseCpaModelsCache,
  type CpaModel,
  type CpaModelLimitsById,
} from "./cpa.ts";
import { fetchModelsDevCatalog, hasSourceProviderMetadata, parseModelsDevCatalog, readBundledModelsDevFallback } from "./models-dev.ts";
import type { MetadataMatchMethod } from "./matching.ts";
import { PI_MODEL_DEFAULTS, buildProviderModels, type BuildProviderModelsResult } from "./provider.ts";
import type { Gpt56ContextWindowMode } from "./settings.ts";
import type { CpaProviderConfig, ModelsDevCatalog } from "./types.ts";

export type MetadataSource = "cache" | "bundled" | "disabled";
export type RefreshTarget = "models" | "metadata" | "all";

export interface CatalogSnapshot {
  cpaModels: CpaModel[];
  cpaUpdatedAt?: number;
  cpaLimits: CpaModelLimitsById;
  cpaLimitsUpdatedAt?: number;
  metadata: ModelsDevCatalog;
  metadataUpdatedAt?: number;
  metadataSource: MetadataSource;
  gpt56ContextWindow: Gpt56ContextWindowMode;
  built: BuildProviderModelsResult;
  /** pi-cliproxyapi-bundle overlay: models described by the package's bundled catalog because the snapshot lacks them. */
  bundledModelIds: string[];
}

type SnapshotSources = Omit<CatalogSnapshot, "gpt56ContextWindow" | "built" | "bundledModelIds">;

export interface SourceRefreshResult {
  attempted: boolean;
  updated: boolean;
  changed: boolean;
  error?: unknown;
}

export interface CatalogRefreshResult {
  snapshot: CatalogSnapshot;
  models: SourceRefreshResult;
  metadata: SourceRefreshResult;
}

export interface ProviderCatalogOptions {
  config: CpaProviderConfig;
  gpt56ContextWindow: Gpt56ContextWindowMode;
  bundledModelsDevPath: string;
  backgroundTimeoutMs?: number;
  manualTimeoutMs?: number;
  writeSnapshot?: typeof writeCache;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

function sameJson(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

// --- pi-cliproxyapi-bundle overlay: bundled catalog for models the snapshot does not know (begin) ---
/**
 * The persistent models.dev snapshot (`~/.cache/pi-cliproxyapi-provider/models-dev-api.json`) is written only by a manual
 * `/cliproxyapi refresh`, and upstream uses it whenever it exists. The package's bundled catalog
 * (`data/models-dev-fallback.json`) is renewed with every provider release, so an old snapshot hides newer bundled data:
 * a model released after the snapshot matched nothing and was registered with the defaults (for a GPT-6 model a
 * 272000-token window, 16384 output tokens, price 0), although the installed package described it.
 *
 * Reported failure (2026-12-13): the snapshot dated 2026-11-23 had no `gpt-6.3-astra`; provider 0.16.39 bundled it with
 * a 1050000-token window. Pi clamped the output of sessions above ~268000 tokens to 16 tokens and recorded their usage
 * as free.
 *
 * The fill keeps the snapshot authoritative: every model the snapshot matches builds exactly as upstream does. Only the
 * models it leaves unmatched are built once more from the bundled catalog, with the same matching rules, aliases,
 * overrides and fallback provider; a model the bundled catalog cannot match either keeps the upstream defaults.
 * `buildFromBundled` receives just the unmatched models.
 */
export function fillUnmatchedFromBundled(
  built: BuildProviderModelsResult,
  cpaModels: CpaModel[],
  buildFromBundled: (models: CpaModel[]) => BuildProviderModelsResult,
): { built: BuildProviderModelsResult; bundledModelIds: string[] } {
  const unmatched = new Set(built.stats.unmatchedModelIds);
  if (unmatched.size === 0) return { built, bundledModelIds: [] };
  const second = buildFromBundled(cpaModels.filter((model) => unmatched.has(model.id)));
  const stillUnmatched = new Set(second.stats.unmatchedModelIds);
  const filled = new Map(second.models.filter((model) => !stillUnmatched.has(model.id)).map((model) => [model.id, model]));
  if (filled.size === 0) return { built, bundledModelIds: [] };
  const matchMethods = { ...built.stats.matchMethods };
  for (const [method, count] of Object.entries(second.stats.matchMethods)) matchMethods[method as MetadataMatchMethod] += count;
  return {
    built: {
      models: built.models.map((model) => filled.get(model.id) ?? model),
      stats: {
        total: built.stats.total,
        enriched: built.stats.enriched + filled.size,
        unmatched: built.stats.unmatched - filled.size,
        matchMethods,
        unmatchedModelIds: built.stats.unmatchedModelIds.filter((id) => !filled.has(id)),
      },
    },
    bundledModelIds: [...filled.keys()],
  };
}

/**
 * What the last built snapshot says about model metadata, for the bundle's own code (`src/metadata.ts`: the notice for
 * an active model on fallback limits, and `/cliproxyapi-bundle doctor`). Published under a `Symbol.for` key on
 * `globalThis`, because the bundle and this generated copy are separate modules.
 */
export const METADATA_STATE_KEY = Symbol.for("pi-cliproxyapi-bundle.metadata-state");
export interface MetadataState {
  providerName: string;
  metadataSource: MetadataSource;
  /** When the persistent snapshot was fetched (ms); absent for the bundled catalog. */
  metadataUpdatedAt?: number;
  /** Models neither the snapshot nor the bundled catalog describes: registered with the fallback limits and price 0. */
  unmatchedModelIds: string[];
  /** Models the snapshot does not know, described by the bundled catalog. */
  bundledModelIds: string[];
  /**
   * The output limit an unmatched model is registered with. A model that still has it runs on the fallback limits; one
   * whose limits the user set (the provider's or Pi's `modelOverrides`) no longer has it.
   */
  fallbackMaxTokens: number;
}
// --- pi-cliproxyapi-bundle overlay (end) ---

export class ProviderCatalog {
  private snapshot?: CatalogSnapshot;
  private activeRefresh?: Promise<CatalogRefreshResult>;
  private activeRefreshTarget?: RefreshTarget;
  private activeRefreshMode?: "background" | "manual";
  private activeRefreshController?: AbortController;
  private readonly activeRefreshWaiters = new Set<symbol>();
  private readonly options: ProviderCatalogOptions;

  constructor(options: ProviderCatalogOptions) {
    this.options = options;
  }

  async load(): Promise<CatalogSnapshot> {
    const cpaCache = await readCache(cpaModelsCachePath(this.options.config), parseCpaModelsCache);
    const limitsCache = await readCache(cpaModelLimitsCachePath(this.options.config), parseCpaModelLimitsCache);
    const metadataSnapshot = await this.loadMetadata();
    return this.setSnapshot({
      cpaModels: cpaCache?.data ?? [],
      cpaUpdatedAt: cpaCache?.fetchedAt,
      cpaLimits: limitsCache?.data ?? {},
      cpaLimitsUpdatedAt: limitsCache?.fetchedAt,
      metadata: metadataSnapshot.data,
      metadataUpdatedAt: metadataSnapshot.fetchedAt,
      metadataSource: metadataSnapshot.source,
    });
  }

  async refresh(
    target: RefreshTarget = "all",
    mode: "background" | "manual" = "manual",
    getDiscoveryApiKey?: () => Promise<string | undefined>,
    signal?: AbortSignal,
  ): Promise<CatalogRefreshResult> {
    if (this.activeRefresh) {
      if (this.activeRefreshTarget === target && this.activeRefreshMode === mode) {
        return this.waitForActiveRefresh(signal);
      }
      await this.activeRefresh;
    }

    const controller = new AbortController();
    this.activeRefreshTarget = target;
    this.activeRefreshMode = mode;
    this.activeRefreshController = controller;
    this.activeRefresh = this.performRefresh(target, mode, getDiscoveryApiKey, controller.signal).finally(() => {
      this.activeRefresh = undefined;
      this.activeRefreshTarget = undefined;
      this.activeRefreshMode = undefined;
      this.activeRefreshController = undefined;
      this.activeRefreshWaiters.clear();
    });
    return this.waitForActiveRefresh(signal);
  }

  current(): CatalogSnapshot | undefined {
    return this.snapshot;
  }

  private async waitForActiveRefresh(signal?: AbortSignal): Promise<CatalogRefreshResult> {
    const refresh = this.activeRefresh;
    if (!refresh) throw new Error("No active refresh");
    if (signal?.aborted) throw signal.reason ?? new Error("Refresh aborted");

    const waiter = Symbol("refresh-waiter");
    this.activeRefreshWaiters.add(waiter);
    let onAbort: (() => void) | undefined;
    const aborted = signal
      ? new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          this.activeRefreshWaiters.delete(waiter);
          if (this.activeRefreshWaiters.size === 0) {
            this.activeRefreshController?.abort(signal.reason ?? new Error("Refresh aborted"));
          }
          reject(signal.reason ?? new Error("Refresh aborted"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      })
      : undefined;

    try {
      return await (aborted ? Promise.race([refresh, aborted]) : refresh);
    } finally {
      this.activeRefreshWaiters.delete(waiter);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  private async performRefresh(
    target: RefreshTarget,
    mode: "background" | "manual",
    getDiscoveryApiKey?: () => Promise<string | undefined>,
    signal?: AbortSignal,
  ): Promise<CatalogRefreshResult> {
    const current = this.snapshot ?? await this.load();
    const sources: SnapshotSources = { ...current };

    const models: SourceRefreshResult = { attempted: target !== "metadata", updated: false, changed: false };
    const metadataResult: SourceRefreshResult = { attempted: target !== "models" && this.options.config.modelsDevEnabled, updated: false, changed: false };

    if (models.attempted) {
      try {
        const requiresKey = this.options.config.authRequired && this.options.config.authHeader;
        const apiKey = requiresKey ? await getDiscoveryApiKey?.() : undefined;
        if (requiresKey && !apiKey) {
          throw new Error("CPA discovery requires a resolved credential");
        }
        const headers = discoveryHeaders(this.options.config, apiKey);
        const timeoutMs = mode === "background" ? this.options.backgroundTimeoutMs ?? 2_000 : this.options.manualTimeoutMs ?? 10_000;
        const limitsRequest = fetchCpaModelLimits(this.options.config.baseUrl, headers, timeoutMs, signal).catch(() => undefined);
        const fresh = await fetchCpaModels(this.options.config.baseUrl, headers, timeoutMs, signal);
        if (mode === "background" && current.cpaModels.length > 0 && fresh.length === 0) {
          throw new Error("CPA automatic discovery returned no models; retained the last successful snapshot");
        }
        const limits = await limitsRequest;
        signal?.throwIfAborted();
        const freshUpdatedAt = Date.now();
        await (this.options.writeSnapshot ?? writeCache)(cpaModelsCachePath(this.options.config), fresh, freshUpdatedAt);
        sources.cpaModels = fresh;
        sources.cpaUpdatedAt = freshUpdatedAt;
        models.changed = !sameJson(current.cpaModels, fresh);
        models.updated = true;
        signal?.throwIfAborted();
        if (limits) {
          try {
            const limitsUpdatedAt = Date.now();
            await (this.options.writeSnapshot ?? writeCache)(cpaModelLimitsCachePath(this.options.config), limits, limitsUpdatedAt);
            sources.cpaLimits = limits;
            sources.cpaLimitsUpdatedAt = limitsUpdatedAt;
            models.changed ||= !sameJson(current.cpaLimits, limits);
          } catch (error) {
            if (signal?.aborted) throw signal.reason ?? error;
          }
        }
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        models.error = error;
      }
    }

    if (metadataResult.attempted) {
      try {
        const fresh = await fetchModelsDevCatalog(this.options.manualTimeoutMs ?? 10_000, signal);
        const freshUpdatedAt = Date.now();
        const changed = !sameJson(current.metadata, fresh);
        await (this.options.writeSnapshot ?? writeCache)(modelsDevCachePath(), fresh, freshUpdatedAt);
        sources.metadata = fresh;
        sources.metadataUpdatedAt = freshUpdatedAt;
        sources.metadataSource = "cache";
        metadataResult.changed = changed;
        metadataResult.updated = true;
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        metadataResult.error = error;
      }
    }

    // pi-cliproxyapi-bundle overlay: setSnapshot is asynchronous (it may read the bundled catalog).
    const snapshot = await this.setSnapshot(sources);
    return { snapshot, models, metadata: metadataResult };
  }

  private async loadMetadata(): Promise<{ data: ModelsDevCatalog; fetchedAt?: number; source: MetadataSource }> {
    if (!this.options.config.modelsDevEnabled) return { data: {}, source: "disabled" };
    const cached = await readCache(modelsDevCachePath(), parseModelsDevCatalog);
    if (cached && hasSourceProviderMetadata(cached.data)) {
      return { data: cached.data, fetchedAt: cached.fetchedAt, source: "cache" };
    }
    return { data: await readBundledModelsDevFallback(this.options.bundledModelsDevPath), source: "bundled" };
  }

  // pi-cliproxyapi-bundle overlay: asynchronous, fills the models the snapshot leaves unmatched from the bundled
  // catalog (fillUnmatchedFromBundled) and publishes the metadata state. Everything else is the upstream snapshot.
  private async setSnapshot(sources: SnapshotSources): Promise<CatalogSnapshot> {
    const { cpaModels, metadata, metadataUpdatedAt, metadataSource } = sources;
    const build = (models: CpaModel[], catalog: ModelsDevCatalog) => buildProviderModels(
      models,
      catalog,
      this.options.config.modelAliases,
      this.options.gpt56ContextWindow,
      this.options.config.modelOverrides,
      this.options.config.metadataFallbackProvider,
      sources.cpaLimits,
    );
    let built = build(cpaModels, metadata);
    let bundledModelIds: string[] = [];
    if (metadataSource === "cache" && built.stats.unmatched > 0) {
      // Read on demand and not kept: the bundled catalog is several megabytes and is needed only while building.
      // A missing or unreadable bundled catalog leaves the upstream result.
      const bundled = await readBundledModelsDevFallback(this.options.bundledModelsDevPath).catch(() => undefined);
      if (bundled) ({ built, bundledModelIds } = fillUnmatchedFromBundled(built, cpaModels, (models) => build(models, bundled)));
    }
    this.snapshot = {
      ...sources,
      gpt56ContextWindow: this.options.gpt56ContextWindow,
      built,
      bundledModelIds,
    };
    const state: MetadataState = {
      providerName: this.options.config.providerName,
      metadataSource,
      ...(metadataUpdatedAt !== undefined ? { metadataUpdatedAt } : {}),
      unmatchedModelIds: [...built.stats.unmatchedModelIds],
      bundledModelIds: [...bundledModelIds],
      fallbackMaxTokens: PI_MODEL_DEFAULTS.maxTokens,
    };
    (globalThis as Record<symbol, unknown>)[METADATA_STATE_KEY] = state;
    return this.snapshot;
  }
}

export function cacheAge(envelope: Pick<CacheEnvelope<unknown>, "fetchedAt"> | undefined, now = Date.now()): string {
  if (!envelope) return "missing";
  const seconds = Math.max(0, Math.round((now - envelope.fetchedAt) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86_400)}d ago`;
}
