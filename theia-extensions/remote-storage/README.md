# RocKIT remote storage

This Theia extension provides the provider-neutral infrastructure for remote
storage workspaces in RocKIT.

The package establishes frontend, backend, common-code, test, and build
boundaries for behavior moved out of `data-sources`. It owns the
provider-neutral RO-Crate merge engine and plugin-host synchronization bridge.

## Intended responsibilities

- remote-storage provider registration and capability discovery;
- provider-neutral workspace and URI handling;
- stable remote resource identity and revision tracking;
- refresh orchestration and connection-status presentation;
- RO-Crate remote-change review and three-way merge;
- conflict resolution, dirty-editor protection, and coordinated remote saves.

Vendor-specific authentication, APIs, filesystems, change feeds, OAuth
configuration, and secrets belong in storage-provider plugins.

The dependency direction is transitional but acyclic: `remote-storage` may use
the provider-neutral registry and mounted-source service from `data-sources`;
`data-sources` does not import `remote-storage`.

Electron also provides an upgrade command for older `gdrive:` workspaces and
data sources. It discovers recent remote workspaces even if they are no longer
open, validates the user-selected Drive for desktop folder, and records the old
URI before switching. After migration, it deletes the obsolete desktop token
through Theia's credential service by key, without reading the token. The
browser app retains its online Drive provider.

For an Electron workspace inside a mounted Drive folder, the local metadata
watcher delegates changes to the shared merge review. The mounted file is read
twice while building a content-revision preview. Applying review keeps edits
dirty until Save. Before a local write, the desktop guard compares the current
metadata with the loaded or reviewed revision, scans for unrepresented files,
and offers a multi-select inclusion list. The chosen files are added to the
crate before that same Save. The guard passes the file version to Theia's write
protection and verifies the resulting file before marking the crate clean.
This protects the observed local version; Drive for desktop's cloud
synchronization and conflict handling remain asynchronous.

Changing the display language requires a frontend reload. RocKIT blocks that
reload while merge review or unsaved edits are pending, and reopens pending
review with an explanatory message. Finish the review and save or discard the
edits before switching languages; review state is not persisted across reloads.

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

`RemoteStorageRevisionService` durably records the exact opaque identity
revision loaded with a workspace, accepted in merge review, or returned by a
successful write. Before Save, core resolves the resource again and compares
it with that accepted baseline. A missing or changed baseline blocks Save; it
is never inferred from the latest remote value. The provider then performs the
authoritative expected-revision write, and core advances the persisted baseline
only from the returned identity. The editor is marked clean only after that
write and the rest of persistence complete successfully.

## Storage-provider protocol 1.0

The serializable plugin-host contract is exported from
`common/remote-storage-provider-protocol.ts`. Providers register a descriptor
with protocol version `1.0`, their URI schemes and capabilities, and a mapping
from supported operations to provider-owned command identifiers. Functions and
other process-local values never cross the boundary.

RocKIT owns the registration, unregistration, listing, dispatch, connection
status, and change-reporting command identifiers. Provider commands implement:

- connection, disconnection, and connection-status checks;
- root selection for workspaces and secondary data sources;
- resource resolution to stable provider/account/root/file identity;
- incremental change pages using opaque cursors;
- optional immediate refresh of mounted roots; and
- base64 file writes guarded by an opaque expected revision.

Paths and revisions are observations, not identity. A rename or move therefore
keeps the same provider file ID and reports its previous path and revision.
Change cursors are persisted only after their page is applied successfully; an
expired cursor requests a full baseline rebuild.

Every provider operation returns a JSON-safe success or error envelope.
Structured error codes distinguish authentication, authorization, missing
resources, read-only providers, revision mismatches, rate or quota limits,
offline and transient failures, unsupported operations, cancellation, and
internal failures. This lets the application decide whether to reconnect,
retry, rebuild, or open conflict review without parsing vendor error text.

For URI-based resource resolution, the provider derives the stable root scope
from the mounted URI. Path and file-ID locators continue to carry an explicit
root reference. This lets the provider-neutral Save coordinator resolve a
metadata resource without parsing vendor URI layouts.

### Provider registry and command bridge

The frontend owns an in-memory `RemoteStorageProviderRegistry`. Registration is
accepted only when provider and extension identifiers, protocol version, URI
schemes, capabilities, operations, and provider-owned command identifiers form
a consistent descriptor. A provider can replace or unregister only its own
registration, and two providers cannot claim the same URI scheme. Host bridge
command identifiers are reserved and cannot be reused as provider operation
commands.

`RemoteStorageProviderCommandBridge` exposes the six application-owned protocol
commands through Theia's command service. It dispatches operation invocations
to the command declared by the selected provider and normalizes missing
providers, unsupported operations, cross-provider inputs, malformed results,
and thrown failures into structured provider error envelopes.

Connection-status and incremental-change reports are validated against the
active registration before they are published as registry events. Change
reports must remain within their declared provider, account, and root scope.
Registry inputs, return values, and event payloads are copied so plugin callers
cannot mutate application state after crossing the command boundary.

### Generic provider UI and status

Registered providers with root-selection and filesystem capabilities are
discovered dynamically. Core registers their URI schemes for remote workspace
routing and exposes them through the generic data-source picker. The provider
owns authentication, account choice, folder browsing, and vendor-specific
errors; core owns mounting, dirty-workspace confirmation, notifications, and
load presentation.

Providers that declare `manual-refresh` implement the serializable `refresh`
operation for a list of mounted provider URIs. Core renders refresh progress,
the last successful check, connected or expired state, and the generic
reconnect action. Providers continue to report background changes through the
incremental-change protocol, while merge review remains entirely in core.

### Provider conformance fixture

The test suite includes a vendor-neutral in-memory storage provider under
`test/support`. It deliberately models the two plugin channels used by the
production design: ordinary reads and renames use filesystem-provider methods,
while root selection, resource resolution, incremental changes, and
expected-revision writes cross the serializable command bridge.

Its conformance suite mounts and unmounts the selected root through generic
data-source persistence, reads and writes metadata, rejects stale revisions,
preserves identity across renames, publishes changes for RO-Crate merge review,
and verifies that a mounted source survives provider removal and works again
after re-registration. The fixture has no Google-specific imports or network
dependencies.

Consumers of that save lifecycle import the side-effect-free public entry point
`remote-storage/lib/browser/remote-storage-save-api`. It exposes only the
provider-neutral save contracts and coordinator, so packages such as
`save-ro-crate` do not load provider UI modules or depend on vendor-specific
markers.

## Localization

Remote-storage strings use the `rockit/remoteStorage` namespace. English text
is kept beside each call as the default, while the extension owns and registers
its Hungarian catalog from `i18n/nls.hu.json`. Provider-neutral synchronization
and review strings use generic keys such as `changesApply`. Provider-owned
strings and translations ship with their plugin.

The working migration checklist is maintained in
[`REMOTE-STORAGE-PLUGIN-MIGRATION.md`](../../REMOTE-STORAGE-PLUGIN-MIGRATION.md).

## Provider implementations

Provider implementations live under `storage-plugins`. The bundled Google
Drive provider documents its OAuth build and publication requirements in
`storage-plugins/google-drive-storage-provider/PRODUCTION-OAUTH.md`; no Google
client ID, OAuth callback, desktop secret, Drive API client, or Drive filesystem
provider is part of this core package.

## Development

```sh
yarn workspace remote-storage build
yarn workspace remote-storage test
```
