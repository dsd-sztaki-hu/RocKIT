# RocKIT remote storage

This Theia extension provides the provider-neutral infrastructure for remote
storage workspaces in RocKIT.

The package establishes frontend, backend, common-code, test, and build
boundaries for behavior moved out of `data-sources`. During the mechanical
Phase A migration it owns the complete built-in Google Drive implementation
and the provider-neutral RO-Crate merge engine.

## Intended responsibilities

- remote-storage provider registration and capability discovery;
- provider-neutral workspace and URI handling;
- stable remote resource identity and revision tracking;
- refresh orchestration and connection-status presentation;
- RO-Crate remote-change review and three-way merge;
- conflict resolution, dirty-editor protection, and coordinated remote saves.

Vendor-specific authentication, APIs, filesystems, and change feeds belong in
storage-provider plugins. During Phase A of the migration, Google Drive remains
built into RocKIT while its code is relocated and separated from generic data
source management.

The dependency direction is transitional but acyclic: `remote-storage` may use
the provider-neutral registry and mounted-source service from `data-sources`;
`data-sources` does not import `remote-storage`.

Remote workspace routing goes through `RemoteWorkspaceProviderRegistry` and
`RemoteStorageWorkspaceService`. Providers register their URI scheme and may
restore a workspace URI from the application hash. The registry remembers a
provider descriptor after its active registration is removed, so an existing
remote workspace keeps its full URI and reports which provider must be enabled
instead of being mistaken for a local folder.

RO-Crate persistence uses `RemoteStorageSaveCoordinator` to discover the
provider responsible for a workspace and normalize remote write outcomes. The
save extension receives provider-neutral `written`, `merged`, `reloaded`, and
failure results; revision validation and provider-specific writes remain with
the active storage provider. This keeps remote merges dirty until explicitly
saved and prevents a reload outcome from being marked as the original local
save.

Consumers of that save lifecycle import the side-effect-free public entry point
`remote-storage/lib/browser/remote-storage-save-api`. It exposes only the
provider-neutral save contracts and coordinator, so packages such as
`save-ro-crate` do not load Google Drive UI modules or depend on vendor-specific
markers.

## Localization

Remote-storage strings use the `rockit/remoteStorage` namespace. English text
is kept beside each call as the default, while the extension owns and registers
its Hungarian catalog from `i18n/nls.hu.json`. Provider-neutral synchronization
and review strings use generic keys such as `changesApply`; the temporary
built-in Drive adapter keeps its vendor-specific text under `googleDrive*` keys
so that catalog can move with the provider in Phase B.

The working migration checklist is maintained in
[`REMOTE-STORAGE-PLUGIN-MIGRATION.md`](../../REMOTE-STORAGE-PLUGIN-MIGRATION.md).

## Built-in Google Drive behavior

Google Drive folders are mounted through the `gdrive:` virtual filesystem and
are not downloaded eagerly. The extension owns Drive authentication, the OAuth
callback backend, filesystem operations, workspace restoration, status and
refresh handling, remote-change detection, and the merge-review UI.

For every mounted Drive root, the extension records a Drive Changes API cursor
with its initial tree snapshot. Refreshes advance that cursor and rescan only
when a change affects the mounted tree. Tree snapshots use the provider-neutral
`RemoteResourceIdentity` model: provider, optional account, mounted root, and
Drive file ID form the stable key, while path, revision, and modification time
describe the current observation. Renames and moves therefore retain identity
instead of becoming unrelated deletion and addition records internally.

The status bar shows the latest successful check and supports immediate refresh
and reconnection. Dirty local metadata is never overwritten during refresh.
Local and remote changes are shown in the provider-neutral Remote Changes
panel, titled for the active provider (for example, **Remote Changes - Google
Drive**). Field-level conflicts can be resolved before the combined crate is
applied as a dirty editor state and explicitly saved. The underlying three-way
merge is provider-neutral and exported from `remote-ro-crate-merge.ts` for
future storage providers.

RocKIT requests the Google Drive `drive` scope because a mounted folder is a
read/write workspace whose existing files can be updated recursively. The
`drive.file` scope alone cannot update arbitrary existing files discovered by a
custom folder browser.

## Google OAuth development configuration

Copy `.env.example` to `.env` at the repository root and configure the secrets
for the two Google OAuth clients:

```dotenv
ROCKIT_GOOGLE_OAUTH_CLIENT_SECRET=<desktop-client-secret>
ROCKIT_GOOGLE_OAUTH_BROWSER_CLIENT_SECRET=<web-client-secret>
```

For local browser development, add this authorized redirect URI to the Google
Web OAuth client:

```text
http://localhost:3000/oauth/google-drive
```

For a deployed browser instance, register the callback resolved from the
application base URL. The Web OAuth client secret is read only by the RocKIT
backend and is not included in the browser bundle.

## Development

```sh
yarn workspace remote-storage build
yarn workspace remote-storage test
```
