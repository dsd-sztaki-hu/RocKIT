# RocKIT Google Drive storage provider

This workspace-hosted VS Code extension is the Google Drive remote-storage
provider for RocKIT. The built-in Drive implementation remains active until
later Phase B steps move its behavior behind this plugin boundary.

The extension activates when RocKIT starts, when a `gdrive:` filesystem URI is
used, or when a Drive command is invoked. Its stable provider metadata is:

- extension: `SZTAKI-DSD.google-drive-storage-provider`;
- provider: `google-drive`;
- filesystem scheme: `gdrive`; and
- remote-storage protocol: `1.0`.

It runs in the workspace extension host because the Electron-first provider
will use Node APIs for the OAuth loopback callback and Google Drive transport.
The package does not contain an OAuth client secret.

## Current lifecycle boundary

On activation the plugin:

- registers the `gdrive` filesystem provider;
- registers all eight provider-operation commands;
- registers its protocol `1.0` descriptor with `remote-storage`;
- restores non-secret account metadata from extension global state;
- restores OAuth tokens from VS Code secret storage and refreshes expired
  access tokens;
- restores per-root Drive change cursors and identity snapshots, then checks
  mounted roots immediately and approximately once per minute; and
- reports connected, disconnected, expired, or recoverable error state through
  the provider protocol.

The `connect` operation generates PKCE and state values, starts a temporary
loopback callback server, opens Google authorization in the system browser,
validates the callback, and exchanges the authorization code without a client
secret. `disconnect` clears both secret tokens and connection metadata. The
`gdrive:` provider implements the VS Code filesystem surface plus stable
identity, revision, expected-revision write, and incremental-change operations.
Drive folder selection, account switching, disconnect, reconnect, and manual
refresh are plugin-owned. The existing Drive command IDs remain compatibility
aliases and delegate provider-neutral mounting, status rendering, progress,
notifications, and merge review to RocKIT core.

Activation is transactional: a rejected host registration or status report
rolls back the filesystem and command registrations. Deactivation unregisters
the provider, disposes every command and filesystem registration, stops the
background change timer, and aborts the lifecycle signal.

## OAuth build configuration

OAuth uses PKCE and never packages a client secret. The build generates
`src/google-drive-oauth-build.json` with the selected build, public-client
source, and a diagnostic fingerprint. Runtime extension mode does not select
or override the OAuth project.

The existing development credential still requires its Google-generated secret
at the token endpoint. Put `ROCKIT_GOOGLE_OAUTH_CLIENT_SECRET` in the repository
`.env` for local development. RocKIT reads it only at runtime; it is excluded
from build metadata, staged plugin files, the public extension API, stored
tokens, and VSIX packages.

Development builds use the current test client by default and can override it
with `ROCKIT_GOOGLE_OAUTH_DEVELOPMENT_CLIENT_ID`. Production builds require
`ROCKIT_GOOGLE_OAUTH_PRODUCTION_CLIENT_ID`; the build fails if it is missing or
malformed. `ROCKIT_BUILD_MODE` is the repository-wide build selector, while
`ROCKIT_GOOGLE_OAUTH_BUILD` can override it for provider packaging diagnostics.

Use `yarn build:electron:production` for a production Electron build and
`yarn package:bundled-plugins:production` for production VSIX files. See
[PRODUCTION-OAUTH.md](PRODUCTION-OAUTH.md) for Cloud Console publication,
verification, build inspection, and release-record steps.

## Module boundaries

The provider is split into independently testable host modules:

- `google-drive-oauth-client.js` owns authorization and access tokens;
- `google-drive-api-client.js` owns Google Drive v3 HTTP transport, uploads,
  downloads, metadata requests, and structured provider-error mapping;
- `google-drive-file-system-provider.js` adapts that API to VS Code filesystem
  stat, listing, read/write, directory, delete, rename, watch, and change-event
  operations;
- `google-drive-change-source.js` traverses Drive change cursors while leaving
  mounted-root filtering to the synchronization layer;
- `google-drive-synchronization-service.js` implements stable identity,
  revisions, compare-and-swap writes, historical binary reads, and translated
  incremental change pages;
- `google-drive-change-monitor.js` discovers mounted roots through filesystem
  watches, persists their cursors/snapshots, polls them, reports generic change
  pages to RocKIT core, and emits remote filesystem events; and
- `google-drive-root-selector.js` owns the account-aware Drive folder browser
  and returns a stable protocol root for a workspace or secondary data source;
  and
- `google-drive-storage-provider.js` composes the modules and exposes the
  provider protocol commands.

The REST client imports no Theia, VS Code, localization, widget, or RocKIT UI
services. Detailed Google error information remains available in the generic
provider error’s `details` object without exposing authorization headers.

## Filesystem behavior

Mounted roots use `gdrive://drive/<root-id>/<display-name>/...`. Path lookup
keeps the mounted root's stable Drive ID and resolves descendants by their
virtual names. Supported Google Docs, Sheets, Slides, and Drawings are exported
as `.docx`, `.xlsx`, `.pptx`, and `.pdf`; shortcuts and unsupported Google-native
types are hidden from directory listings.

Mutations honor VS Code's create, overwrite, and recursive options, protect the
mounted root, reject cross-workspace moves and moves into a folder itself, and
emit filesystem change events. Provider authentication, permission, missing
resource, collision, quota, rate-limit, offline, and availability failures map
to standard `FileSystemError` categories while retaining the structured API
error as the cause. Remote-originated watch events are added with the Changes
API so the explorer refreshes after external creates, edits, deletes, renames,
and moves.

## Synchronization operations

`resolveResource`, `getChanges`, and `writeFile` now implement protocol `1.0`.
Resource identity is keyed by provider, optional account, root ID, and Drive
file ID; mutable path and opaque revision observations are returned alongside
it. Revisions include Drive version, binary head revision, modified time, and
checksum data so expected-revision writes reject stale content.

RocKIT core now invokes `resolveResource` and `writeFile` for RO-Crate metadata
Save. URI resolution derives the mounted Drive root without exposing Drive URI
parsing to core. The write re-reads current metadata, compares the opaque
expected revision, uploads only on an exact match, and returns the resulting
identity so core can persist the new accepted revision.

The internal revision reader returns the current file or a historical binary
revision when Drive exposes a downloadable head revision. Google-native
historical exports are reported as unsupported instead of silently returning
the wrong version.

The first change request scans a root and returns a baseline cursor. Later
requests translate Drive changes into created, modified, deleted, renamed, and
moved records, preserve previous paths and revisions, paginate without dropping
overflow, and return `resetRequired` for lost in-memory state or an expired
Drive token.

The change monitor restores each mounted root's opaque cursor and identity
snapshot from extension global state. It polls only roots with active `gdrive:`
filesystem watches, drains immediately available pages, and reports each page
through `rockit.remoteStorage.reportChanges`. A cursor is persisted only after
core accepts that report, so a host failure retries the same page instead of
silently losing it. Merge review, dirty-editor protection, and conflict choices
remain in provider-neutral RocKIT core.

## Development

Run the focused tests from the repository root:

```sh
yarn workspace google-drive-storage-provider test
```

Create a standalone VSIX from this directory with:

```sh
yarn package:vsix
```

From the repository root, package every built-in provider with:

```sh
yarn package:bundled-plugins
```

The Drive VSIX is written to `dist/storage-plugins`. The root
`rockitBundledPlugins` configuration also stages the extension in `plugins/`
during `yarn download:plugins`; Electron Builder copies that directory into the
packaged application's resources.
