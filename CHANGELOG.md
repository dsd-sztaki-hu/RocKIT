# Changelog

All notable changes to RocKIT will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.1] - 2026-12-14

### Added

- Added Google Drive data sources, including folder and single-file selection,
  refresh, change review, and interactive conflict resolution. The browser uses
  a bundled storage provider plugin; the desktop app supports mounted Drive folders.
- Added ROHub repository integration with Keycloak authentication, linking,
  RO-Crate ZIP export, updates, and file synchronization.
- Added an InvenioRDM repository provider with type detection, API token
  validation, draft export, updates and deletion, import, linking,
  synchronization, and metadata crosswalks.
- Added RO-Crate 1.3 support for newly generated crates while preserving the
  specification version of existing crates.
- Added in-app application updates.
- Added embedded AI agent connections through the Agent Client Protocol (ACP),
  including provider discovery, saved chat history, authentication, permission
  handling, and access to RO-Crate tools through MCP.
- Added ARP, Harvard Dataverse, and Zenodo as initial repositories when the
  repository registry is empty, with support for connections without API keys
  and indicators for unauthenticated connections.
- Added detection and validation feedback for missing local and external
  payload files.

### Changed

- Generalized remote-to-local conversion to convert RO-Crate identifiers from
  any repository into workspace-relative identifiers.
- Extended the global entity library to support reusable entity types beyond
  people and improved identification of entities with the same name.
- Added structured localization to repository provider operations.
- Preserved folder hierarchy when importing files from InvenioRDM and Zenodo.
- Improved ReCrate layouts for adding entities and reviewing AI suggestions.
- Updated versioned documentation and documentation links.
- Separated browser and Electron plugin staging and packaging, including
  production build support and macOS update archives.

### Fixed

- Fixed validation, export, synchronization, and preview navigation for paths
  and identifiers containing Unicode or URI-encoded characters.
- Fixed handling of RO-Crates with missing `@context` or `@graph` properties
  and improved validation error cards.
- Prevented conflicting File and Dataset types and improved duplicate-ID
  handling.
- Restored undo for schema deletion and added confirmation before removal.
- Fixed saving when the editor does not have focus and routed repository
  synchronization through application state and persistence services.
- Fixed mismatches between entity selection and bulk-edit targets.
- Fixed discarded edits persisting in the global entity library, automatic
  imports of people when opening crates, and silent failures on corrupt library JSON.
- Fixed AI review state being cleared when rejecting a change before saving.
- Fixed workspace file highlighting and filtering to respect shared ignore
  rules, including `.gitignore`.
- Fixed repository-scoped linked dataset listings, bare PID handling, and
  false-positive Zenodo repository detection.
- Preserved source modification times in ZIP exports, corrected imported
  external-file identifiers, and removed false unsaved markers after conversion.
- Corrected generated root metadata and omitted empty `datePublished` and
  `directoryLabel` properties.
- Fixed intermittent Linux startup window sizing.
- Updated the Unicode preview integration test to match UTF-8 hex anchors.

## [1.1.0] - 2026-11-13

### Added

- Added a plugin-based repository provider architecture for ARP, Dataverse, and
  Zenodo integrations.
- Added automatic repository type detection and an option to trigger detection
  when adding a repository.
- Added a crosswalk registry and default crosswalk definitions for transforming
  metadata during repository operations.
- Added per-export crosswalk selection and editing, with the selected crosswalk
  reused for later uploads and synchronization.
- Added comprehensive Schema.org-to-Dataverse and Schema.org-to-Zenodo
  crosswalk definitions, including support for compact Schema.org metadata in
  Dataverse exports.
- Added repository links to RO-Crates after Zenodo exports and updates.
- Added progress reporting for repository plugin operations.
- Added unit, integration, and end-to-end test coverage for repository and
  crosswalk workflows.

### Changed

- Upgraded Eclipse Theia from 1.65.2 to 1.76.0.
- Upgraded ReCrate from 0.1.62 to 0.1.63.
- Moved repository browsing, import, export, synchronization, linking, update,
  and draft deletion operations into repository provider plugins.
- Made repository integrations capability-driven so that RocKIT only presents
  operations supported by the selected provider.
- Moved the Plugins menu action to the Visual Studio Code-compatible extension
  view.
- Improved repository status feedback, including warnings when a repository
  type is missing.

### Deprecated

### Removed

- Removed the legacy repository implementations built into the core
  application after their operations were moved to provider plugins.
- Removed the obsolete test repository provider.

### Fixed

- Restored lazy Dataverse tree browsing and name-only filtering.
- Restored application update checks by allowing requests to the GitHub API.
- Fixed localization issues in menu items.
- Fixed Windows compatibility issues in unit, integration, MCP, and end-to-end
  tests.
- Fixed OpenCode detection and MCP configuration compatibility on Windows.
- Fixed the dataset selection styling and several repository warning states.

### Security

## [1.0.10] - 2026-10-02

This is the baseline release from which the changelog is maintained. For changes
in this and earlier releases, see the Git history.

[Unreleased]: https://github.com/dsd-sztaki-hu/RocKIT/compare/v1.1.1...HEAD
[1.1.1]: https://github.com/dsd-sztaki-hu/RocKIT/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/dsd-sztaki-hu/RocKIT/compare/v1.0.10...v1.1.0
[1.0.10]: https://github.com/dsd-sztaki-hu/RocKIT/releases/tag/v1.0.10
