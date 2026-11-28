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

## Current fix: measured prompt-cache lifetimes (`src/registration.ts`, written for 0.16.26)

Pi's built-in CacheWarmer refreshes a session's prompt cache only for models that declare a `promptCache` lifetime (seconds per retention tier; Pi refreshes at 90% of it). CLIProxyAPI's models carry none, so Pi never warms them. Gemini 4 Neon on CLIProxyAPI caches implicitly, without a documented lifetime. Local Pi sessions measured on 2026-11-28 showed this (pairs of consecutive requests of the same model; cache read of the second request against the first one's prompt):

- `gemini-4-neon-xhigh`: the cache was reused in 85 of 88 gaps of 30-45 minutes and in none of 4 gaps of 45-50 minutes.
- `gemini-4-neon-high`: the cache was reused up to 57.5 minutes, with misses from 40.3 minutes.

The overlay's `normalizeProviderModels` (the shared path of the initial registration and of both `refreshModels` paths) gives exactly these two models `promptCache: { short: 2400, long: 2400 }`. They match by the ID's last `/` segment, so routed IDs such as `bts/gemini-4-neon-xhigh` get it too; the ID is not rewritten.

- 2400 s (40 minutes) is an empirical scheduling estimate, not a provider guarantee. It is not established that Pi's one-token replay renews Gemini's implicit cache.
- These models are registered at price 0, so Pi's economics stop each refresh, unless an extension overrides the decision (orche's `mainCache.warming` does this while an orche background job runs).
- A model that already carries a `promptCache` keeps it. `models.json` `modelOverrides["gemini-4-neon-xhigh"].promptCache` still overrides it per model.
- Every other model, Claude and GPT included, is normalized exactly as upstream does.

The measurement script is `orche/scripts/cache-gaps.py` in oh-my-pi-extensions. Re-run it before changing the value or adding models to `MEASURED_PROMPT_CACHE`.

## Updating

The automatic provider update (`.github/workflows/update-provider.yml`) runs the bundle's tests. `test/overlay.test.ts` fails when the newly installed provider changed a file the overlay replaces. In that case the update is not committed. To move to such a version:

1. Run `npm install pi-cliproxyapi-provider@<version>`, then compare the new upstream file with the overlay copy.
2. If upstream now resolves routing-prefixed IDs itself (`src/matching.ts`) or declares Gemini prompt-cache lifetimes (`src/registration.ts`), remove that file from `manifest.json` and from `pi-cliproxyapi-provider/`. If no file remains, remove the overlay.
3. Otherwise, copy the new upstream file and re-apply the marked overlay change. Record the new file's sha256 as `upstreamSha256`, and the version as `writtenFor` (top-level, or on the file's entry when it differs).
4. Run `npm run typecheck` and `npm test`.
