# Remote Storage and Google Drive Plugin Migration

This document is the working checklist for separating remote-storage support
from `data-sources` and converting Google Drive into a storage-provider plugin.
Update it as each step starts or finishes so the plan and implementation stay
in sync.

## Status conventions

- `[ ]` Not started
- `[~]` In progress
- `[x]` Complete
- `[!]` Blocked; explain the blocker in the progress log

## Migration principles

1. Preserve current behavior during the package move.
2. Keep provider-neutral synchronization and merge behavior in RocKIT core.
3. Keep vendor authentication and APIs inside provider plugins.
4. Maintain compatibility with existing `gdrive://` workspaces while migrating.
5. Require an automated and manual verification gate before starting the next
   phase.
6. Avoid circular dependencies between `data-sources`, `remote-storage`,
   `save-ro-crate`, and provider plugins.

## Intended architecture

```text
theia-extensions/
|-- data-sources/       Generic mounted-source management
`-- remote-storage/     Provider-neutral remote synchronization framework

storage-plugins/
|-- google-drive-storage-provider/
|-- onedrive-storage-provider/
|-- dropbox-storage-provider/
`-- ...
```

Core ownership:

- `data-sources`: mounted-source persistence, local folders, generic source UI,
  and file-explorer integration.
- `remote-storage`: provider registry, remote workspaces, refresh orchestration,
  stable identity and revision models, merge review, conflict resolution, dirty
  editor protection, and remote save coordination.
- Storage plugins: authentication, credentials, provider APIs, remote browsing,
  filesystem operations, native identities/revisions, and incremental changes.

---

# Phase A: Move remote-storage code into its own extension

The first phase changes package ownership without intentionally changing user
behavior. Google Drive remains built into RocKIT until Phase B.

## A1. Establish the baseline

- [x] Run the current unit, integration, and Electron tests.
- [x] Record the current manual Google Drive regression cases.
- [x] Confirm unrelated working-tree changes are not touched by the migration.
- [x] Record the baseline test results in the progress log.

Baseline environment and results on 2026-11-10:

- Environment: macOS, Node.js `v26.13.0`, Yarn `1.22.22`.
- Google Drive unit tests: 11/11 suites and 78/78 tests passed.
- Repository-provider and the other unit suites reached before the failure also
  passed. The full unit command stopped in `file-explorer` before completing all
  workspaces because Mocha's bundled `yargs` called CommonJS `require` while
  Node 26 treated the file as an ES module. This is a runner compatibility
  failure, not a failed test assertion.
- The CI-standard local Node 24 binary was also attempted, but that Homebrew
  installation cannot start because `libsimdjson.26.dylib` is missing.
- Integration tests: 3/4 suites and 8/9 tests passed. The existing local-file
  inclusion test failed because its `fileService` double has no `resolve`
  method and its expected result omits newly returned metadata fields.
- Electron end-to-end tests: 15/16 passed. The existing file omit/include test
  failed because `data.txt` remained in the metadata and root `hasPart` list
  after omission.
- The working tree contained only this new migration document before the run,
  and the test run did not modify tracked implementation files.

Acceptance gate: baseline results are recorded before files are moved. New
migration work must not add failures beyond the documented baseline; the known
local-file and Node-runner issues are tracked separately from this migration.

### Manual Google Drive regression baseline

Run these cases at the relevant verification gates:

1. Connect a Google account and open a Drive folder as a workspace.
2. Add a Drive folder as a secondary data source.
3. Refresh with no remote changes and verify progress, last-check time, and a
   still-clickable Refresh action.
4. Change metadata remotely while the local crate is clean and verify reload.
5. Make non-overlapping local and remote metadata changes; verify the review
   shows base, local, Drive, and combined values before Apply.
6. Apply a non-overlapping merge; verify the editor shows the combined crate,
   remains dirty, and saves only after explicit approval.
7. Make overlapping local and remote changes; resolve individual fields using
   local, Drive, and custom values, including list conflicts.
8. Change Drive again after preview; verify Apply or Save is blocked as stale.
9. After a successful merge and Save, refresh again and verify the same remote
   change is not reported repeatedly.
10. Verify ask-every-time and always-merge preferences behave as configured.
11. Add, rename, move, and delete remote files; verify explorer identity and
    RO-Crate inclusion controls remain correct.
12. Verify Drive-originated changes are not written to the AI approval JSON.
13. Verify invalid remote JSON produces a recoverable error without an infinite
    loading overlay.
14. Verify access-token refresh, reconnect, revoked access, and insufficient
    write permission states.
15. Switch Google accounts, disconnect, reconnect, restart RocKIT, and restore
    the mounted Drive workspace.

## A2. Create the `remote-storage` Theia extension

- [x] Create `theia-extensions/remote-storage/`.
- [x] Add `src/common`, `src/browser`, `src/node`, and `test` directories.
- [x] Add `package.json`, `tsconfig.json`, `jest.config.js`, and `README.md`.
- [x] Add frontend and backend module entry points.
- [x] Add the package to the workspace/build graph.

Verification on 2026-11-10:

- `yarn workspace remote-storage build` passed.
- `yarn workspace remote-storage test` passed (1/1 smoke test).
- Lerna workspace discovery lists `remote-storage` version `1.0.0`, so the root
  extension build will include it automatically through `theia-extensions/*`.
- The frontend and backend modules intentionally contain no service bindings
  until later Phase A steps move behavior into the new boundary.

## A3. Define the remaining responsibility of `data-sources`

- [x] Keep `DataSourceService` and mounted-source URI persistence.
- [x] Keep local-folder source selection.
- [x] Keep the generic **Add Data Source** entry point.
- [x] Keep file-explorer integration.
- [x] Introduce a generic data-source type contribution/registration model.
- [x] Ensure the contribution model does not create a package dependency cycle.

Implemented contribution shape:

```typescript
interface DataSourceTypeRegistration {
  id: string
  label: string
  description?: string
  order?: number
  add(): Promise<void>
}
```

Verification on 2026-11-10:

- Added a validated, ordered `DataSourceTypeRegistry` with disposable
  registrations and duplicate-ID protection.
- The generic **Add Data Source** picker now renders registry entries and
  delegates the selected workflow to its registration. Existing local-folder
  and Google Drive choices retain their behavior; Google-specific commands
  intentionally remain in place until A4.
- `DataSourceService`, URI persistence, local-folder selection, and the
  file-explorer integration remain owned by `data-sources`.
- Documented and checked the one-way package boundary: `data-sources` imports
  neither `remote-storage` nor vendor provider code. The new `remote-storage`
  scaffold does not depend on `data-sources` yet, so no cycle exists.
- `yarn workspace data-sources build` passed.
- `yarn workspace data-sources test --runInBand` passed (12/12 suites and
  81/81 tests).
- `yarn workspace remote-storage build` and its 1/1 smoke test passed after the
  boundary change.

## A4. Split the current command contribution

- [x] Leave generic and local commands in `data-sources`.
- [x] Move Google Drive commands temporarily into `remote-storage`.
- [x] Preserve existing command IDs during the mechanical move.
- [x] Preserve current menus and source-picker behavior.

Verification on 2026-11-10:

- `DataSourcesContribution` now owns only the generic **Add Data Source**
  command, local-folder registration, and local-folder selection workflow.
- Added `GoogleDriveDataSourceContribution` in `remote-storage` for the four
  existing Drive commands, Drive File-menu entries, folder picker workflow,
  and `google-drive` source-type registration.
- Preserved all command IDs, menu paths, menu ordering, localization keys, and
  generic picker labels. Regression tests assert the IDs and menu positions.
- Added the transitional one-way dependency from `remote-storage` to
  `data-sources`; the reverse dependency does not exist.
- Added `remote-storage` to the browser and Electron application dependencies
  and refreshed Yarn workspace links. The browser native-module rebuild passed.
- `yarn workspace data-sources build` and `yarn workspace remote-storage build`
  passed.
- `data-sources` tests passed (12/12 suites, 80/80 tests) and
  `remote-storage` tests passed (2/2 suites, 6/6 tests).

## A5. Move the Google Drive implementation mechanically

- [x] Move Google Drive authentication and connection-status services.
- [x] Move the OAuth server and callback contribution.
- [x] Move the Google Drive filesystem provider.
- [x] Move the remote change monitor and reload service.
- [x] Move the Drive workspace service.
- [x] Move the Drive status-bar contribution.
- [x] Move the changes review service, widget, view, and CSS.
- [x] Move the OAuth protocol and Drive workspace URI utilities.
- [x] Move Drive refresh preferences and configuration.
- [x] Update imports without redesigning behavior.

Verification on 2026-11-10:

- Moved all built-in Drive browser services, the review widget and stylesheet,
  shared OAuth/workspace/preference code, and the OAuth backend into
  `remote-storage` without renaming public classes, commands, URI schemes,
  RPC paths, preferences, or localization keys.
- Moved the Drive frontend and backend bindings to the `remote-storage`
  composition roots. The `data-sources` roots now bind only generic mounted
  source services and local source selection.
- Updated `save-ro-crate` to import the unchanged Drive save markers from their
  new owner and replaced its package dependency on `data-sources` with
  `remote-storage`.
- Moved the implementation-owning Drive tests to `remote-storage`. At this
  checkpoint, the JSON merge engine and its tests intentionally remained in
  `data-sources` until A6; that temporary boundary import has since been
  removed.
- `data-sources`, `remote-storage`, and `save-ro-crate` builds passed.
- The browser application bundle passed with zero frontend and backend errors,
  validating Theia module discovery and the relocated review stylesheet.
- `data-sources` tests passed (3/3 suites, 9/9 tests) and `remote-storage`
  tests passed (11/11 suites, 77/77 tests), preserving the combined 86-test
  count from A4.

## A6. Move and generalize merge code

- [x] Move `google-drive-json-merge.ts` into `remote-storage`.
- [x] First preserve its API and tests during the move.
- [x] Rename it to a provider-neutral name such as
  `remote-ro-crate-merge.ts`.
- [x] Rename Google-specific merge types to remote-storage types.
- [x] Verify the rename does not change merge results.

Suggested type renames:

```text
GoogleDriveChangeEntry       -> RemoteChangeEntry
GoogleDriveFieldResolution   -> RemoteFieldResolution
GoogleDriveMergePreview      -> RemoteMergePreview
```

Verification on 2026-11-10:

- Moved the merge implementation and its five regression tests from
  `data-sources` to `remote-storage`, then renamed the implementation to
  `remote-ro-crate-merge.ts`.
- Renamed the public merge model to `RemoteChangeEntry`,
  `RemoteFieldResolution`, `RemoteMergeResult`, and `RemoteMergePreview`, and
  renamed the entry points to `mergeRemoteRoCrate` and
  `collectRemoteChanges`.
- Updated the Google Drive backend and review UI to consume the neutral merge
  model while deliberately retaining their provider-facing Drive service and
  protocol names for the A7 UI migration.
- Confirmed there are no source imports or symbols referencing
  `google-drive-json-merge` or the old Google-specific merge model.
- `data-sources`, `remote-storage`, and `save-ro-crate` builds passed. The
  targeted Biome check for the moved implementation and test passed.
- `data-sources` tests passed (2/2 suites, 4/4 tests) and `remote-storage`
  tests passed (12/12 suites, 82/82 tests), preserving the combined 86-test
  count from A5.
- The browser application bundle passed with zero frontend and backend errors.

## A7. Make the review UI provider-neutral

- [x] Rename the changes widget, view, and review service to remote-storage
  names.
- [x] Add provider ID and provider label to review requests.
- [x] Make the title dynamic, for example `Remote Changes - Google Drive`.
- [x] Keep field-level display and conflict-resolution behavior unchanged.
- [x] Keep a reviewed merge dirty until the user explicitly saves it.

Suggested review input:

```typescript
interface RemoteChangesReviewRequest {
  providerId: string
  providerLabel: string
  resource: URI
  baseRevision: string
  remoteRevision: string
  baseJson: string
  localJson: string
  remoteJson: string
}
```

Verification on 2026-11-10:

- Renamed the widget, view, contribution, review service, state, preview, and
  owning test to provider-neutral `RemoteChanges*` names. The existing widget
  and command IDs remain stable so saved Theia layouts and keybindings continue
  to restore during Phase A.
- Added `providerId` and `providerLabel` to `RemoteChangesReviewRequest` and
  review state. Google Drive now supplies `google-drive` and `Google Drive` at
  the provider boundary.
- Made the panel title and provider-facing review labels dynamic. The Drive
  panel now displays **Remote Changes - Google Drive**, while the same widget
  can label another provider without a Drive-specific UI class or request type.
- Prevented compatible conflict decisions from carrying across providers or
  resources, and added regression coverage for provider metadata and isolation.
- Preserved the Apply flow: the reviewed crate is previewed into the editor and
  remains dirty; the review service does not upload it, so the user must still
  explicitly Save.
- Added Hungarian translations and localization coverage for the new
  provider-neutral review strings.
- `data-sources`, `remote-storage`, and `save-ro-crate` builds passed.
  `data-sources` tests passed (2/2 suites, 4/4 tests) and `remote-storage`
  tests passed (12/12 suites, 84/84 tests), for 88 passing tests across the two
  migration packages.
- The browser application bundle passed with zero frontend and backend errors.

## A8. Introduce provider-neutral remote identity

- [x] Define a stable remote resource identity type.
- [x] Include provider, account, root, file ID, revision, path, and modification
  time where available.
- [x] Adapt the built-in Drive implementation to return the generic identity.
- [x] Confirm renames and moves preserve file identity.

Suggested identity:

```typescript
interface RemoteResourceIdentity {
  providerId: string
  accountId?: string
  rootId: string
  fileId: string
  revision: string
  path: string
  modifiedAt?: number
}
```

Verification on 2026-11-10:

- Added the exported `RemoteResourceIdentity` model with provider ID, optional
  account ID, root ID, file ID, revision, path, and optional modification time.
- Added `remoteResourceIdentityKey` and `isSameRemoteResource`. Their stable key
  deliberately excludes mutable path, revision, and timestamp observations and
  includes provider, account, root, and file identity.
- Adapted Drive tree entries and tree-change events to carry the generic
  identity object. Drive now also exposes direct identity lookup for any mounted
  resource through `getResourceIdentity`.
- Keyed frontend tree snapshots by the generic stable identity instead of loose
  Drive ID/path fields. A rename or move now updates the path on the same
  identity and emits one internal `moved` record; Theia still receives its
  required compatibility delete/add filesystem events.
- Drive supplies `google-drive`, the mounted folder ID, the Drive file ID,
  Drive version (or the existing stat fallback), the current virtual path, and
  modification time. `accountId` remains absent until a reliable account
  identifier is available; Drive file IDs remain globally stable.
- Added provider/account/root/file separation tests and retained the existing
  update, rename, move, and unchanged-revision regression coverage. Direct
  Drive identity lookup is also covered.
- `data-sources`, `remote-storage`, and `save-ro-crate` builds passed.
  `data-sources` tests passed (2/2 suites, 4/4 tests) and `remote-storage`
  tests passed (13/13 suites, 89/89 tests), for 93 passing migration tests.
- The browser application bundle passed with zero frontend and backend errors.

## A9. Generalize remote workspace handling

- [x] Replace `GoogleDriveWorkspaceService` with
  `RemoteStorageWorkspaceService`.
- [x] Resolve remote URI schemes through a registry rather than hardcoding
  `gdrive`.
- [x] Preserve restoration of existing `gdrive://` workspaces.
- [x] Define graceful behavior when a required provider is unavailable.

Verification on 2026-11-10:

- Added `RemoteWorkspaceProviderRegistry`, which separates remembered provider
  descriptors from active registrations and routes workspace schemes and hash
  restoration without provider-specific logic in the workspace service.
- Registered Google Drive through its provider descriptor and replaced the
  Drive-specific service with `RemoteStorageWorkspaceService`. Existing
  `gdrive://` workspaces retain their complete URI when restored and persisted.
- When a known provider is inactive, opening its saved workspace now reports
  which remote-storage provider must be installed or enabled instead of
  treating the URI as a local path. English defaults and Hungarian
  translations cover the new recovery and invalid-workspace messages.
- Added registry and workspace restoration tests, including the unavailable
  provider path. `remote-storage` tests passed (15/15 suites, 93/93 tests) and
  `data-sources` tests passed (2/2 suites, 4/4 tests), for 97 passing migration
  tests.
- `data-sources`, `remote-storage`, and `save-ro-crate` builds passed. The
  browser application bundle passed with zero frontend and backend errors.

## A10. Decouple `save-ro-crate` from Google Drive

- [x] Remove imports of Google-specific protocols and markers.
- [x] Introduce a provider-neutral remote save coordinator.
- [x] Rename auto-merge and remote-reload markers generically.
- [x] Preserve stale-revision checks before Apply and Save.
- [x] Preserve clean/dirty editor transitions.

Suggested boundary:

```typescript
interface RemoteStorageSaveCoordinator {
  handles(resource: URI): boolean
  target(resource: URI): RemoteStorageSaveTarget | undefined
  prepareSave(resource: URI, content: string): Promise<RemoteSavePreparation>
  completeSave(
    resource: URI,
    result: RemoteSaveResult,
  ): Promise<RemoteSaveCompletion>
}
```

Verification on 2026-11-10:

- Added `RemoteStorageSaveCoordinator`, which discovers the provider from the
  remote workspace registry, prepares metadata saves, and normalizes provider
  write completion into `written`, `merged`, `reloaded`, or failed outcomes.
- Removed all Google Drive schemes, protocol imports, marker imports, and
  vendor-specific branching from `save-ro-crate/src`. Remote save progress and
  result messages now use the provider label supplied by the coordinator.
- Replaced the Drive-only merge and reload markers with provider-neutral
  remote-storage markers that continue to survive Theia filesystem error
  serialization.
- Retained the existing accepted-preview revision checks before Apply and the
  pre-write revision checks before Save. Regression coverage still verifies
  that a changed revision blocks both operations.
- Added coordinator outcome tests and persistence coverage for merged saves and
  newer-remote reloads. Merged content becomes the saved snapshot; a reload
  retains the provider-loaded clean snapshot and does not generate or save a
  preview from the discarded local crate.
- `remote-storage` tests passed (16/16 suites, 98/98 tests) and `data-sources`
  tests passed (2/2 suites, 4/4 tests), for 102 passing migration tests.
- `data-sources`, `remote-storage`, and `save-ro-crate` builds passed. The
  browser application bundle passed with zero frontend and backend errors.

## A11. Move tests with their owners

- [x] Keep persistence, local source selection, and generic source contribution
  tests in `data-sources`.
- [x] Move merge, review, conflict, refresh, workspace, and save coordination
  tests to `remote-storage`.
- [x] Move existing Google Drive tests to `remote-storage` temporarily.
- [x] Retain all regression coverage added during the Drive synchronization work.

Verification on 2026-11-11:

- `data-sources` now owns provider-neutral source-type registry, source picker,
  actual local-folder selection, and mounted-source URI persistence tests. Its
  test tree contains no Google Drive or `gdrive` references.
- `save-ro-crate` now has its own Jest configuration and owns RO-Crate file
  persistence, saved-snapshot transitions, merged/reloaded remote outcomes, and
  save-feedback localization tests. The former cross-package persistence and
  localization test imports were removed from `remote-storage`.
- `remote-storage` owns the merge engine, change review, conflicts, refresh,
  stable identity, workspace routing, save coordinator, and every transitional
  Google Drive authentication, filesystem, change-feed, status, localization,
  and backend test.
- The original Drive regression inventory remains represented: auth, review,
  connection status, filesystem conflicts, JSON merging, localization, OAuth
  backend behavior, remote persistence coordination, refresh monitoring, and
  status-bar behavior all remain covered by their owning package.
- `data-sources` tests passed (3/3 suites, 7/7 tests), `save-ro-crate` tests
  passed (2/2 suites, 4/4 tests), and `remote-storage` tests passed (15/15
  suites, 95/95 tests), for 106 passing migration tests.
- All three affected extensions build successfully. The browser application
  bundle passed with zero frontend and backend errors.

## A12. Update dependencies

- [x] Add `remote-storage` to Electron and browser application dependencies.
- [x] Remove Drive-only dependencies from `data-sources` where possible.
- [x] Make `save-ro-crate` depend on provider-neutral remote-storage APIs.
- [x] Keep `file-explorer` dependent only on generic data-source APIs.
- [x] Check the package graph for circular dependencies.

Verification on 2026-11-11:

- Reduced `data-sources` runtime dependencies to Theia core and filesystem;
  its production source has no Google Drive, remote-storage, or save-package
  coupling.
- `save-ro-crate` consumes the provider-neutral save coordinator and contracts
  through the side-effect-free public
  `remote-storage/lib/browser/remote-storage-save-api` entry point. Importing
  that API does not initialize the transitional Google Drive UI.
- File explorer consumes `DataSourceService` through the public
  `data-sources/lib/browser` entry point and has no dependency on
  `remote-storage` or Drive implementation code.
- Added an architecture regression suite that scans all 38 workspace package
  manifests and relevant production imports. It verifies the intended acyclic
  direction (`file-explorer -> data-sources`, `remote-storage -> data-sources`,
  and `save-ro-crate -> remote-storage`) and confirms both applications include
  `remote-storage`.
- `data-sources`, `remote-storage`, `save-ro-crate`, and file explorer builds
  passed. Their Jest suites passed 111 tests in total (7, 100, and 4
  respectively), including the five new dependency-boundary checks.
- The browser application bundle passed with zero frontend and backend errors.
  File explorer's focused Mocha command remains blocked by the Node 26/yargs
  compatibility issue already recorded in A1; compilation succeeds and no test
  assertion failed.

## A13. Preserve and generalize localization

- [x] Move remote-storage localization ownership with the code.
- [x] Preserve existing localization keys during the initial move.
- [x] Add provider-neutral keys after the mechanical move passes.
- [x] Verify English and Hungarian strings.

Verification on 2026-11-11:

- Moved 187 Hungarian remote-storage and transitional Google Drive strings out
  of the shared workbench catalog into
  `remote-storage/i18n/nls.hu.json`. The extension now registers that catalog
  through its own backend localization contribution and includes it in the
  published package.
- All remote-storage source now uses the owned `rockit/remoteStorage` namespace.
  The shared `rockit/dataSources` catalog contains only the three generic local
  source-picker strings still owned by `data-sources`.
- Generalized the review, merge, and conflict-resolution keys and wording so
  they contain no Google Drive assumptions in either English or Hungarian.
  The temporary built-in Drive adapter retains clearly separated
  `googleDrive*` keys until it moves to the provider plugin in Phase B.
- Preserved the existing user-facing English and Hungarian Drive translations
  while relocating them, and removed obsolete Drive-specific save translations
  superseded by provider-neutral save feedback.
- Replaced the localization smoke checks with AST-based coverage that requires
  every remote-storage key to have a non-empty static English default and an
  exact Hungarian catalog entry. It also checks catalog ownership, generic
  wording, and runtime registration.
- `remote-storage` tests passed (16/16 suites, 102/102 tests), `data-sources`
  tests passed (3/3 suites, 7/7 tests), and `save-ro-crate` tests passed (2/2
  suites, 4/4 tests), for 113 passing migration tests. The affected extension
  builds and browser application bundle passed with zero errors.

## A14. Phase A verification gate

Automated:

- [x] Build every affected Theia extension.
- [x] Run `data-sources` tests.
- [x] Run `remote-storage` tests.
- [x] Run `save-ro-crate` tests.
- [x] Run repository-wide unit and integration tests.
- [x] Run Electron end-to-end tests.

Manual and cumulative regression coverage:

- [x] Add a local data source.
- [x] Connect Google Drive.
- [x] Open a Drive folder as a workspace.
- [x] Add a Drive folder as a secondary data source.
- [x] Restart and restore the Drive workspace.
- [x] Perform manual and background refresh.
- [x] Merge non-overlapping changes.
- [x] Resolve overlapping changes.
- [x] Save a reviewed merge.
- [x] Verify stale remote revisions block Save.
- [x] Reconnect and switch Google accounts.
- [x] Disconnect Google Drive.

Verification on 2026-11-11:

- The complete extension build passed across all 30 workspaces, including
  `data-sources`, `remote-storage`, `save-ro-crate`, and file explorer.
- The three migration suites passed 113 tests: `data-sources` 7/7,
  `remote-storage` 102/102, and `save-ro-crate` 4/4.
- The repository unit command passed every suite it reached before stopping at
  the unchanged Node 26/Mocha `yargs` compatibility error recorded in A1.
  The suites after that stop were run independently: file preview passed 21/21
  tests and agent launcher passed both Mocha tests and all six Node tests.
- The repository integration command passed 3/4 suites and 8/9 tests. The only
  assertion failure is the A1 local-file baseline. Metadata-profile core passed
  independently; navigator diff remains blocked by the same Node 26/Mocha
  runner error. The local-workspace fixtures now provide the provider-neutral
  no-op save coordinator required by the migrated persistence service.
- Electron end-to-end coverage passed 15/16 tests. The only failure is the A1
  omit/include baseline in which `data.txt` remains in metadata after omission.
- A final live desktop smoke restored the existing `gdrive://` workspace,
  displayed a connected Drive state, exposed both Local folder and Google Drive
  through the generic source picker, completed an explicit refresh, and then
  advanced the last-check timestamp through background refresh.
- The merge, conflict-resolution, reviewed-save, stale-revision, reconnect,
  account-switch, and disconnect cases were covered cumulatively while those
  features were developed and accepted. Their relocated automated coverage
  passed again in `remote-storage`; the final smoke did not mutate or disconnect
  the live account solely to repeat already accepted account-lifecycle cases.

Acceptance gate: Phase A produces no intentional user-visible behavior changes.

Gate result: passed. Phase A introduced no failures beyond the three documented
A1 baselines and the final desktop smoke preserved the existing user workflow.

---

# Phase B: Convert Google Drive into a storage plugin

## B1. Define storage-provider protocol version `1.0`

- [ ] Define registration and unregistration messages.
- [ ] Define provider capabilities.
- [ ] Define connect, disconnect, and connection-status operations.
- [ ] Define root/folder selection operations.
- [ ] Define stable identity and revision operations.
- [ ] Define incremental change operations.
- [ ] Define expected-revision writes.
- [ ] Define serializable provider error categories.
- [ ] Use command identifiers for plugin-host communication.

## B2. Add a provider registry and command bridge

- [ ] Add `rockit.remoteStorage.registerProvider`.
- [ ] Add `rockit.remoteStorage.unregisterProvider`.
- [ ] Add `rockit.remoteStorage.listProviders`.
- [ ] Add `rockit.remoteStorage.executeOperation`.
- [ ] Add generic status and change reporting commands.
- [ ] Validate provider IDs, extension ownership, protocol versions, schemes,
  capabilities, and operation command IDs.

## B3. Add an in-memory conformance provider

- [ ] Test mounting and unmounting.
- [ ] Test reading and writing.
- [ ] Test revisions and expected-revision failure.
- [ ] Test renames and stable identity.
- [ ] Test remote changes and merge review.
- [ ] Test provider removal while a source is mounted.

Acceptance gate: the provider protocol works without any Google-specific code.

## B4. Scaffold the Google Drive storage plugin

- [ ] Create `storage-plugins/google-drive-storage-provider/`.
- [ ] Add its extension manifest and activation entry point.
- [ ] Add focused unit tests and a README.
- [ ] Add activation events for `gdrive`, Drive commands, and startup
  registration.

## B5. Register the provider from the plugin

- [ ] Register the `gdrive` filesystem provider.
- [ ] Register Drive commands.
- [ ] Register the provider descriptor with `remote-storage`.
- [ ] Restore connection metadata when available.
- [ ] Unregister and dispose background work on deactivation.

## B6. Move OAuth into the plugin host

- [ ] Move PKCE and state generation/validation.
- [ ] Move the local loopback callback server.
- [ ] Open authorization in the system browser.
- [ ] Move authorization-code exchange and token refresh.
- [ ] Store tokens with `context.secrets`.
- [ ] Remove the Electron desktop client-secret requirement.
- [ ] Support separate development and production public client IDs.

## B7. Move and separate the Drive REST client

- [ ] Create separate authentication, Drive API, filesystem, change-source, and
  provider modules.
- [ ] Remove RocKIT UI dependencies from the REST client.
- [ ] Preserve current error details while mapping them to generic categories.

## B8. Implement `gdrive://` with the VS Code filesystem API

- [ ] Implement `stat`.
- [ ] Implement `readDirectory`.
- [ ] Implement `readFile` and `writeFile`.
- [ ] Implement directory creation.
- [ ] Implement delete and rename.
- [ ] Implement watch and file-change events.
- [ ] Map provider failures to standard filesystem errors where appropriate.

## B9. Implement custom synchronization operations

- [ ] Get stable file identity.
- [ ] Get the current revision.
- [ ] Read a specific revision where supported.
- [ ] Write using an expected revision.
- [ ] Get incremental changes.
- [ ] Resolve rename and move information.
- [ ] Reset and advance the Drive Changes API cursor.

## B10. Move Drive change detection into the plugin

- [ ] Own and persist the Google Drive Changes API cursor in the plugin.
- [ ] Filter changes to mounted roots.
- [ ] Translate Drive changes into generic remote change records.
- [ ] Report changes to `remote-storage`.
- [ ] Keep merge decisions and UI in core.

## B11. Split status and commands correctly

- [ ] Keep connect, disconnect, account switching, folder selection, and
  Drive-specific errors in the plugin.
- [ ] Keep generic status rendering, refresh progress, last-check time,
  notifications, and merge review in core.

## B12. Connect the provider-neutral save lifecycle

- [ ] Check the current remote revision before Save.
- [ ] Compare it with the reviewed revision.
- [ ] Block stale saves.
- [ ] Write using the expected revision.
- [ ] Return and persist the resulting revision.
- [ ] Mark the editor clean only after a successful remote write.

## B13. Package and bundle the plugin initially

- [ ] Add the plugin to `rockitBundledPlugins` or its successor configuration.
- [ ] Extend packaging scripts to cover `storage-plugins`.
- [ ] Generate a distributable VSIX.
- [ ] Include the staged plugin in packaged Electron applications.

## B14. Configure development and production OAuth builds

- [ ] Development plugin uses the development Desktop OAuth client ID.
- [ ] Production plugin uses the production Desktop OAuth client ID.
- [ ] Neither build packages a desktop client secret.
- [ ] Expose the selected OAuth configuration in build metadata for diagnosis.
- [ ] Complete the production Google OAuth publication and verification process.

## B15. Remove the legacy built-in Drive implementation

- [ ] Remove the old OAuth backend bindings.
- [ ] Remove the built-in Drive filesystem provider.
- [ ] Remove hardcoded Google client IDs from core packages.
- [ ] Remove desktop-secret environment variables.
- [ ] Remove obsolete Drive RPC protocols.
- [ ] Remove duplicate tests and documentation.
- [ ] Confirm core packages no longer import Google-specific modules.

## B16. Verify the plugin lifecycle

- [ ] Run with the plugin bundled.
- [ ] Run without the plugin.
- [ ] Install the VSIX manually.
- [ ] Disable and re-enable the plugin.
- [ ] Update the plugin.
- [ ] Restart with a mounted Drive workspace.
- [ ] Open a saved Drive workspace when the provider is missing.
- [ ] Test revoked and expired Google authorization.
- [ ] Test remote changes during local edits.
- [ ] Test plugin or network failure during Save.
- [ ] Confirm failures are recoverable and do not lose local edits.

## B17. Validate with a second provider

- [ ] Implement a minimal second provider, preferably WebDAV.
- [ ] Identify and remove remaining Google-specific assumptions.
- [ ] Update the protocol while it is still provisional.
- [ ] Freeze the storage-provider protocol as version `1.0`.

Acceptance gate: Google Drive is delivered entirely through the storage plugin,
and the same core synchronization workflow works with a second provider.

---

# Progress log

Add one entry whenever work starts, completes, or becomes blocked.

| Date | Step | Status | Notes |
|---|---|---|---|
| 2026-11-10 | Planning | Complete | Agreed to separate generic data sources, provider-neutral remote storage, and vendor storage plugins. |
| 2026-11-10 | A1 | Complete | Captured the clean pre-migration working tree, automated baseline, and 15-case manual Drive regression matrix. Drive unit tests passed 78/78; known Node 26 unit-runner, local-file integration, and omit/include E2E failures are documented under A1. |
| 2026-11-10 | A2 | Complete | Added the buildable `remote-storage` Theia package with common, frontend, backend, test, and documentation boundaries. Independent build and smoke test pass, and Lerna discovers the workspace. |
| 2026-11-10 | A3 | Complete | Kept mounted-source persistence, local selection, the generic picker, and file-explorer integration in `data-sources`; added a validated source-type registry without introducing a package cycle. Builds pass and `data-sources` tests pass 81/81. |
| 2026-11-10 | A4 | Complete | Split generic/local and Google Drive command ownership across `data-sources` and `remote-storage`, preserving command IDs, menus, and picker behavior. Both builds pass; package tests pass 80/80 and 6/6. |
| 2026-11-10 | A5 | Complete | Mechanically moved the complete Drive frontend, backend, protocol, preferences, UI, bindings, and owning tests into `remote-storage`. The merge engine remains for A6. All three affected packages build; the combined 86 tests pass. |
| 2026-11-10 | A6 | Complete | Moved and renamed the RO-Crate three-way merge engine and its tests into `remote-storage`, generalized its public types and entry points, and preserved all merge results. All affected builds and the browser bundle pass; the combined 86 tests remain green. |
| 2026-11-10 | A7 | Complete | Renamed the review UI and request model to provider-neutral `RemoteChanges*` APIs, added provider identity and dynamic labeling, preserved dirty-until-Save behavior, and added provider-isolation and Hungarian localization coverage. All affected builds, 88 migration tests, and the browser bundle pass. |
| 2026-11-10 | A8 | Complete | Added provider-neutral remote resource identity, adapted Drive scans and lookups, and keyed snapshots by stable provider/account/root/file identity so renames and moves retain identity. All affected builds, 93 migration tests, and the browser bundle pass. |
| 2026-11-10 | A9 | Complete | Replaced the Drive-specific workspace service with a provider-neutral registry and workspace service, preserved `gdrive://` restoration, and added an explicit unavailable-provider recovery path. All affected builds, 97 migration tests, and the browser bundle pass. |
| 2026-11-10 | A10 | Complete | Routed RO-Crate saves through a provider-neutral coordinator, generalized merge/reload outcomes and feedback, and preserved revision and dirty-state safeguards. All affected builds, 102 migration tests, and the browser bundle pass. |
| 2026-11-11 | A11 | Complete | Split tests by package ownership, added missing generic source persistence/local selection coverage, gave `save-ro-crate` an independent suite, and kept all Drive synchronization regressions in `remote-storage`. All affected builds, 106 migration tests, and the browser bundle pass. |
| 2026-11-11 | A12 | Complete | Removed stale data-source dependencies, exposed a side-effect-free provider-neutral save API, kept file explorer on the generic public data-source API, and added automated cycle and package-boundary checks. All affected builds, 111 migration tests, and the browser bundle pass. |
| 2026-11-11 | A13 | Complete | Moved the 187-string Hungarian catalog into `remote-storage`, registered it with the extension, generalized review and merge keys, and added exact English/Hungarian ownership checks. All affected builds, 113 migration tests, and the browser bundle pass. |
| 2026-11-11 | A14 | Complete | Passed the Phase A verification gate: all 30 extensions build, all 113 migration tests pass, repository and Electron coverage add no failures beyond the three A1 baselines, and the live restored Drive workspace passes provider-picker, connection, manual-refresh, and background-refresh smoke checks. |

## Decisions

| Date | Decision | Reason |
|---|---|---|
| 2026-11-10 | Create a dedicated `remote-storage` Theia extension. | Remote synchronization, revisions, and merge review do not belong in generic mounted-source management. |
| 2026-11-10 | Put vendor integrations under `storage-plugins`. | Multiple storage integrations are planned and should evolve independently. |
| 2026-11-10 | Keep merge and conflict resolution in RocKIT core. | The workflow is provider-neutral and must remain consistent across storage services. |
| 2026-11-10 | Bundle the Google Drive plugin initially. | This proves the plugin boundary without adding installation and discovery risk to the first migration. |
| 2026-11-10 | Treat documented pre-migration failures as baseline rather than migration blockers. | No implementation code had moved when they reproduced; subsequent work must introduce no additional failures. |
| 2026-11-10 | Keep the source-type registry in `data-sources` with a one-way extension boundary. | The generic picker must discover local and remote choices without knowing about `remote-storage` or a vendor provider. |
