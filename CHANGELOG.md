# Changelog

## [Unreleased]

### Fixed

- An old models.dev snapshot no longer hides models the installed provider describes. Models the snapshot leaves unmatched are built from the package's bundled catalog (source overlay of `src/catalog.ts`); before, such a model was registered with fallback limits and price 0 until a manual `/cliproxyapi refresh metadata`.

### Added

- A one-time warning when the session's active model has no models.dev metadata and still runs on the fallback limits (not for models whose limits were set with `modelOverrides`).
- `/cliproxyapi-bundle doctor` reports `model metadata`: the snapshot's age, models described by the installed catalog instead of the snapshot, and models without metadata.

### Changed

- Update verified compatibility to Pi 1.10.0 and provider 0.16.40.
- Update verified compatibility to Pi 1.8.0 and provider 0.16.33.
- Update verified compatibility to Pi 1.7.0 and provider 0.16.27.

