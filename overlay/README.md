# Source overlay of pi-cliproxyapi-provider

The bundle ships fixes to files of [pi-cliproxyapi-provider](https://github.com/0xRichardH/pi-cliproxyapi-provider) (MIT, Copyright (c) 2026 Richard Hao) here, until upstream has them. The installed npm package is not edited. When the bundle loads the provider (`src/index.ts` `loadUpstream`), `src/overlay.ts` takes these steps:

1. It checks that each file listed in `manifest.json` still has its `upstreamSha256` in the installed package.
2. It copies the installed package once to `<bundle>/.provider-overlay/<version>-<hash>/`. That directory is generated and ignored by git. Copies of other versions are removed when they are a day old.
3. It replaces the listed files with the copies under `pi-cliproxyapi-provider/`.
4. It loads the provider's `extensions/index.ts` from that copy.

If a listed upstream file has changed, the overlay is skipped and the unmodified package loads. The same happens when the copy cannot be written. `/cliproxyapi-bundle doctor` then reports `provider source overlay` as a warning with the reason.

A separate install of the provider (`npm:pi-cliproxyapi-provider` in Pi's settings, see "No double loading" in the bundle README) loads instead of the bundle and never uses this overlay.

## Current fix: routing-prefixed model IDs (`src/matching.ts`, written for 0.16.13)

CLIProxyAPI can expose a model under a credential prefix, for example `bts/claude-opus-5-5`. The full ID matched nothing in models.dev metadata. Upstream 0.16.13 then registered it with the defaults: `reasoning: false`, no thinking levels, a 128k context window and zero cost. Pi clamped every thinking level of such a model to `off`.

The overlay's `findMetadataMatch` handles this in three steps:

1. **Full ID first.** It runs the upstream rules on the full ID, unchanged and in the same order: alias, exact key, unique metadata ID, canonical owner, owner hint, unique suffix and normalized suffix, then the fallback provider.
2. **Remainder only on no match.** Only if nothing matches does it drop the leftmost `segment/` and apply the same rules to the rest. It repeats this one segment at a time. So `bts/anthropic/claude-opus-5-5` meets the key `anthropic/claude-opus-5-5` before the bare name is tried.
3. **No guessing.** The upstream uniqueness checks still apply, so an ambiguous remainder stays unmatched.

The model keeps its full ID in three places:

- the registered model;
- `modelOverrides` keys;
- the request to the proxy, which routes by the prefix.

An alias of the full ID still wins over everything. An alias of the bare name (for example `claude-opus-4-6-thinking`) also applies to its prefixed IDs when the full ID matches nothing.

## Current fix: measured prompt-cache lifetimes (`src/registration.ts`, introduced for 0.16.26)

Pi's built-in CacheWarmer refreshes a session's prompt cache only for models that declare a `promptCache` lifetime (seconds per retention tier; Pi refreshes at 90% of it). CLIProxyAPI's models carry none, so Pi never warms them. Gemini 4 Neon on CLIProxyAPI caches implicitly, without a documented lifetime. Local Pi sessions measured on 2026-11-28 showed this (pairs of consecutive requests of the same model; cache read of the second request against the first one's prompt):

- `gemini-4-neon-xhigh`: the cache was reused in 85 of 88 gaps of 30-45 minutes and in none of 4 gaps of 45-50 minutes.
- `gemini-4-neon-high`: the cache was reused up to 57.5 minutes, with misses from 40.3 minutes.

The overlay's `normalizeProviderModels` (the shared path of the initial registration and of both `refreshModels` paths) gives exactly these two models `promptCache: { short: 2400, long: 2400 }`. They match by the ID's last `/` segment, so routed IDs such as `bts/gemini-4-neon-xhigh` get it too; the ID is not rewritten.

- 2400 s (40 minutes) is an empirical scheduling estimate, not a provider guarantee. It is not established that Pi's one-token replay renews Gemini's implicit cache.
- These models are registered at price 0, so Pi's economics stop each refresh, unless an extension overrides the decision (orche's `mainCache.warming` does this while an orche background job runs).
- A model that already carries a `promptCache` keeps it. `models.json` `modelOverrides["gemini-4-neon-xhigh"].promptCache` still overrides it per model.
- No other model gets a prompt-cache lifetime from this overlay.

The measurement script is `orche/scripts/cache-gaps.py` in oh-my-pi-extensions. Re-run it before changing the value or adding models to `MEASURED_PROMPT_CACHE`.

## Current fix: message-anchored tool additions (`src/registration.ts`, `src/codex-compat.ts`, verified against 0.16.46)

A CLIProxyAPI `/responses` probe for `gpt-6.3-astra`, `gpt-6.2-sol` and `gpt-6.2-astra` returned HTTP 200 and completed with a call to a function declared only in a second developer `additional_tools` item after user and assistant messages. The probe included mid-conversation developer text and `strict: null` functions. This verifies the wire format on that deployment, not cache hits or support by other routes.

`normalizeProviderModels` defaults `supportsMidConvoSystemMessages` and `supportsAdditionalTools` to true only for those exact IDs on `openai-responses`, at registration and on both refresh paths. A routing prefix can select a different backend, so metadata matching does not grant this capability. Existing model flags and Pi's `models.json` `modelOverrides` take precedence; see the [opt-out example](../README.md#tool-search-on-verified-responses-models). No `supportsMidConvoEffort` (for these Responses models) or synthetic tool search is enabled.

Pi 1.10 puts even the first declarations in `input`, without a top-level `tools` field. The upstream `before_provider_request` adapter only rewrites top-level function tools. The overlay also sets `strict: null` for functions in each developer `additional_tools` item on these models, without changing schemas or unrelated input. Pi itself appends the newly discovered tools and developer text, preserving the prior input prefix. Direct `streamSimple` calls do not run this extension hook.

## Current fix: per-message effort for verified Claude models (`src/registration.ts`, verified on CLIProxyAPI 8.1.35)

Upstream leaves `supportsMidConvoEffort` off for Claude because CLIProxyAPI used to reject per-message `output_config` with `Extra inputs are not permitted`. Pi then sends the effort in the top-level `output_config`, which is part of the cached prompt, so every effort change rebuilt the whole prompt cache.

Probes on 2026-12-25 through CLIProxyAPI 8.1.35 (an 11,000-token prompt, effort low → high, Pi's own Anthropic driver):

| Request after the change | Cache read | Cache write |
|---|---:|---:|
| `claude-opus-5-6`, top-level effort | 0 | 11,078 |
| `claude-opus-5-6`, per-message effort | 11,060 | 20 |
| `claude-opus-5-6` in a tool loop, top-level effort | 526 | 11,527 |
| `claude-opus-5-6` in a tool loop, per-message effort | 11,981 | 69 |

An invalid effort value in a marker is rejected with a 400, so markers are not silently dropped. `claude-opus-5-5`, `claude-opus-5`, `claude-sonnet-5-6`, `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-fable-5-2` and `claude-fable-5-1`, and all eight under the `bts/` prefix, also kept the cache with per-message effort (without a tool loop).

`normalizeProviderModels` sets the flag for exactly these IDs on `anthropic-messages`. Other prefixes, fixed-effort aliases (`claude-opus-5-5-high`) and other Claude models register as upstream. Explicit model compat and `models.json` `modelOverrides` win; see the [opt-out example](../README.md#effort-changes-on-verified-claude-models). Probe a model the same way before adding it to `MID_CONVO_EFFORT_MODELS`.

## Current fix: full context across model families (`src/provider.ts`, written for 0.17.8)

Upstream 0.17.8 prefers `/v1beta/models` even in `full` mode. For `gpt-6.3-astra` this replaced the models.dev window of 1,050,000 tokens with 272,000. With `gpt56ContextWindow: "full"`, `modelFromMetadata` now uses a positive integer `limit.context` from the matched models.dev entry for every family, whether from the snapshot or bundled catalog. Missing or invalid windows fall back to route limits and provider defaults. Explicit model overrides still apply last. `canonical`, output limits and modalities keep upstream behavior.

## Current fix: bundled catalog for models the snapshot does not know (`src/catalog.ts`, written for 0.16.40)

The provider keeps a persistent models.dev snapshot (`~/.cache/pi-cliproxyapi-provider/models-dev-api.json`). Only a manual `/cliproxyapi refresh` writes it, and upstream uses it whenever it exists. The package's bundled catalog (`data/models-dev-fallback.json`) is renewed with every provider release. An old snapshot therefore hid newer bundled data: a model released after the snapshot matched nothing and was registered with the defaults, although the installed package described it.

Reported failure (2026-12-13): the snapshot was dated 2026-11-23 and had no `gpt-6.3-astra`. Provider 0.16.39 bundled that model with a 1,050,000-token window, but it was registered with a 272,000-token window, 16,384 output tokens and price 0. Pi clamped the output of sessions above about 268,000 tokens to 16 tokens, and their usage was recorded as free.

The overlay's `setSnapshot` now does this for a snapshot-backed build:

1. **The snapshot stays authoritative.** Every model the snapshot matches uses the snapshot's metadata.
2. **Only unmatched models use the bundled catalog.** They are built once more from it with the same matching rules, aliases, overrides and fallback provider (`fillUnmatchedFromBundled`). Subject to the full-context rule above, both builds use the proxy's limits from `/v1beta/models` and capabilities from `/v1/models?client_version=pi` when available (provider 0.17.8). The bundled catalog is read on demand and not kept in memory.
3. **No guessing.** A model the bundled catalog cannot match either keeps the upstream result, including any proxy-supplied limits.

Nothing changes when the snapshot is missing (the bundled catalog is already the source), when models.dev metadata is disabled, or when the bundled catalog cannot be read. `/cliproxyapi refresh metadata` still renews the snapshot and is still the way to pick up changed limits or prices of models the snapshot already knows.

The overlay also publishes what the last snapshot says under `Symbol.for("pi-cliproxyapi-bundle.metadata-state")` on `globalThis`: the provider name, the snapshot's source and fetch time, the models left unmatched, the models described by the bundled catalog, and the output limit an unmatched model is registered with. The bundle reads it in `src/metadata.ts`:

- **Warning for the active model.** When a session starts on, or switches to, a model that is still unmatched and still has the fallback output limit, the bundle warns once per model: the model is on fallback limits and price 0, and how to fix it. Without a UI the warning goes to stderr. An unmatched model with a different output limit from the proxy or a manual override is not warned about. That covers CLIProxyAPI aliases such as `claude-opus-5-5-high` with `modelOverrides` in the provider's config or in Pi's `models.json`: their limits are the user's choice, although their price stays 0.
- **`/cliproxyapi-bundle doctor`.** The `model metadata` item warns when the snapshot does not know models the installed catalog describes (run `/cliproxyapi refresh metadata`), and counts the models without metadata.

## Updating

The automatic provider update (`.github/workflows/update-provider.yml`) runs the bundle's tests. `test/overlay.test.ts` fails when the newly installed provider changed a file the overlay replaces. In that case the update is not committed. To move to such a version:

1. Run `npm install pi-cliproxyapi-provider@<version>`, then compare the new upstream file with the overlay copy.
2. Remove a file from `manifest.json` and `pi-cliproxyapi-provider/` once upstream covers all its fixes: routing-prefixed metadata (`src/matching.ts`), Gemini lifetimes and verified Responses compatibility (`src/registration.ts`), nested `strict: null` (`src/codex-compat.ts`), bundled metadata fallback (`src/catalog.ts`), or full model context (`src/provider.ts`). If only one of the two Responses files is still needed, check the shared `supportsAnchoredTools` import. If no file remains, remove the overlay. Without the `src/catalog.ts` overlay nothing publishes the metadata state, so `src/metadata.ts` reports nothing.
3. Otherwise, copy the new upstream file and re-apply the marked overlay change. Record the new file's sha256 as `upstreamSha256`, and the version as `writtenFor` (top-level, or on the file's entry when it differs).
4. Run `npm run typecheck` and `npm test`.
