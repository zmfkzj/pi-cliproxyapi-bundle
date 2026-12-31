# Changelog

## [Unreleased]

### Fixed

- Changing the thinking level of a Claude 5 model no longer rebuilds the whole prompt cache. The models verified on CLIProxyAPI 8.1.35 now use Pi's per-message effort (`supportsMidConvoEffort`, source overlay of `src/registration.ts`). Older proxies reject it; the README shows the opt-out.

- Gemini models no longer fail with `400 Unknown name "embed"` after `tool_search` loads MCP tools whose schemas carry non-standard keys (ElevenLabs). Such keys are dropped from tool parameters of Gemini Chat Completions requests (`src/gemini-schema.ts`).

- An old models.dev snapshot no longer hides models the installed provider describes. Models the snapshot leaves unmatched are built from the package's bundled catalog (source overlay of `src/catalog.ts`); before, such a model was registered with fallback limits and price 0 until a manual `/cliproxyapi refresh metadata`.

### Added

- A one-time warning when the session's active model has no models.dev metadata and still runs on the fallback limits (not for models whose limits were set with `modelOverrides`).
- `/cliproxyapi-bundle doctor` reports `model metadata`: the snapshot's age, models described by the installed catalog instead of the snapshot, and models without metadata.

### Changed

- In `full` mode, prefer the models.dev context window over proxy limits across all model families. Keep explicit overrides, proxy output limits and `canonical` mode unchanged.
- Port the catalog and registration overlays to provider 0.17.8. Preserve proxy limits and capabilities when filling missing metadata, and honor `grammarToolModels` on configured Responses routes. The update tests now cover discovery with and without the optional endpoints.

- Update verified compatibility to Pi 1.12.0 and provider 0.16.49.
- Update verified compatibility to Pi 1.10.0 and provider 0.16.40.
- Update verified compatibility to Pi 1.8.0 and provider 0.16.33.
- Update verified compatibility to Pi 1.7.0 and provider 0.16.27.

