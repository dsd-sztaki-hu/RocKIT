# Google Drive desktop/browser refactor plan

Status: steps 1–3 and 5 implemented and code-verified. Step 4's Web OAuth code is implemented, and a single-user localhost Drive load/save has been reported successful. Production hosting, Google Cloud publication, live two-user verification, and desktop platform checks remain open.

## Goal and target behavior

- **Electron:** RocKIT opens a folder exposed by Google Drive for desktop as an ordinary local `file:` workspace or data source. Google Drive for desktop handles Google sign-in and cloud sync. The Electron distribution contains no RocKIT Google OAuth client, Drive API integration, or Google refresh token.
- **Hosted browser app:** RocKIT keeps direct online Google Drive access through a separate Google **Web application** OAuth client and the Drive provider. Its OAuth callback and token handling must work for a remotely hosted, potentially multi-user app.
- **Security outcome:** A modified Electron build cannot reuse RocKIT's Desktop OAuth identity. The browser's client ID remains public, but its authorized origin/redirect and any server-side secret are controlled by the institutional deployment. This does not authenticate the browser code or prevent a malicious desktop app from accessing files its user can access.

## 1. Confirm behavior and migration contract (design complete)

- [x] Record the supported desktop path: open a Google Drive for desktop folder as a workspace and add it as a local data source. Confirm that existing local-folder flows cover both; add a Drive-specific entry or guidance only where users need help finding the folder.
- [x] Define the installer, sign-in, and folder-selection flow when Drive for desktop is absent, present but not mounted, or cannot be detected reliably.
- [x] Define how desktop handles streamed files, offline files, files that are still downloading, missing/unmounted Drive folders, and Google-native Docs/Sheets/Slides links. Keep the scope of any unsupported file types explicit.
- [x] Define the save contract: `saved locally` means the filesystem write succeeded; RocKIT does not claim that Google Drive has uploaded it. Decide whether to show any sync status only if a reliable source of that status is available.
- [x] Define how an existing Electron `gdrive:` workspace or data source is migrated to a selected local folder. Preserve existing workspace data and avoid silently rewriting remote URIs or dropping unsaved edits.
- [x] Define the browser hosting model and account/session isolation before changing OAuth. Decide whether Drive API traffic and refresh tokens remain in the hosted Theia backend; document the resulting restricted-scope verification and security-assessment obligations.

### Step 1 decisions and acceptance contract

1. **Desktop entry:** Provide an Electron-only “Connect Google Drive folder” action for either opening a workspace or adding a data source. Both paths delegate to the existing local `file:` folder picker and workspace/data-source services. The user selects the actual synced folder; RocKIT does not assume a fixed Drive path or use Google OAuth. The generic local-folder option remains usable. The current `data-sources.add.local-folder` command already opens a folder picker and stores its URI; the ordinary Open Folder action already invokes Theia's workspace command. Stream and mirror mode need hands-on validation in step 3.
2. **Installer handoff:** When that Electron action is chosen on supported macOS or Windows, check whether Drive for desktop is installed through an OS-appropriate application registration check. If it is absent, open Google's [official Drive for desktop installation instructions](https://support.google.com/drive/answer/10838124) in the system browser; those instructions contain the current platform download buttons. Tell the user to install/sign in, and offer **Try again** when they return. Do not fetch or execute an installer inside RocKIT. If the app is installed but no Drive folder is mounted, guide the user to launch/sign in to Drive, then retry folder selection. An inconclusive install check must still offer **Choose folder** and **Get Drive for desktop** so a custom install is not blocked. On Linux, where Google does not offer Drive for desktop, offer the browser version or the generic local-folder path without presenting an unsupported installer.
3. **Local files:** Treat an accessible streamed or mirrored Drive folder like any other local folder. A streamed file can hydrate when read; if it is unavailable offline or still downloading, show the filesystem error and allow retry without overwriting it. If the mount disappears, retain the URI and offer to retry or choose the folder again. Google-native Docs/Sheets/Slides entries are links to browser editors, not ordinary local document contents; do not treat them as editable RO-Crate files.
4. **Save and change semantics:** Watch the selected folder and re-read files after events. Also reconcile on open/resume and watcher recovery. A successful RocKIT write means **saved locally**; Drive for desktop owns upload/download state. Do not display **synced to Drive** unless a reliable status source is implemented. Preserve dirty-editor and external-change conflict handling for `ro-crate-metadata.json`.
5. **Existing users:** On an old Electron `gdrive:` mount, retain its URI and data until the user chooses the corresponding local folder and RocKIT validates it can open the expected RO-Crate. Never infer a local path from a Drive ID or silently replace a URI. Switch only after dirty changes are resolved and the new local workspace/data source opens; keep a recovery route if Drive for desktop is missing. Remove old OAuth tokens by their Theia credential key through the migration path after the legacy plugin has been omitted.
6. **Hosted browser boundary:** Target an HTTPS browser deployment with authenticated, per-user isolated Theia backend/plugin-host instances. Keep Drive API traffic, refresh tokens, and change cursors in that user's backend storage; route the Web OAuth callback to the instance that initiated it and bind OAuth state/PKCE to that session. The current browser package does not provide RocKIT login or per-user isolation, so deploying it as a shared multi-user service requires that hosting layer first. A shared plugin host with the current extension-global SecretStorage is not acceptable. If full `drive` scope remains and restricted Drive data traverses the backend, plan for Google's restricted-scope verification **and security assessment**; a later scope reduction to `drive.file` may change that requirement.

## 2. Make plugin packaging target-specific (complete)

- [x] Split the shared `rockitBundledPlugins` staging/package path so browser builds include the Google Drive provider and Electron builds exclude it. Keep repository plugins available on both targets.
- [x] Update `scripts/stage-local-vscode-plugins.js`, `scripts/package-bundled-plugins.js`, root build scripts, and Electron packaging so a stale browser plugin cannot enter Electron's allowlisted `dist/electron-plugins` resource.
- [x] Remove the production Desktop client ID requirement from the Electron build. Block browser production packaging until the Web OAuth flow is implemented.
- [x] Inspect browser and Electron staged plugin sets, and complete an Electron production build without a Google client ID. Browser production artifact inspection follows the Web OAuth implementation in step 4.

Verification: `yarn build:electron:production` passed without
`ROCKIT_GOOGLE_OAUTH_PRODUCTION_CLIENT_ID`; `yarn build:browser` passed in
development mode; the Electron plugin lifecycle E2E test passed. Target checks
confirmed that browser staging includes the Drive provider, Electron's
`dist/electron-plugins` contains only the eight allowed extensions, and browser
production staging/package commands stop until Web OAuth is ready. Packaged
macOS/Windows installers and the Drive for desktop user flow remain for steps 3
and 6.

Release gate: this intermediate checkout is not ready to distribute. Existing
Electron `gdrive:` workspaces need the migration in step 5, and hosted browser
production OAuth remains blocked until step 4.

## 3. Complete the Electron local-folder workflow (implementation complete)

- [x] Add the Electron-only Connect Google Drive folder action. Detect an absent Drive for desktop installation and open Google's official installer instructions in the system browser; support Try again, installed-but-not-mounted guidance, inconclusive detection, and the Linux fallback described in step 1.
- [x] Match the browser File menu hierarchy: Electron exposes Google Drive under Open from Remote and Add Data Source, with each entry selecting the corresponding local Drive for desktop folder flow.
- [x] Reuse `data-sources.add.local-folder` and normal Theia local workspace opening for Drive for desktop folders. The Drive-specific menu action delegates to those local flows rather than register a remote provider.
- [x] Start the Electron folder picker in a discovered mounted Drive folder. Detect macOS CloudStorage and common Windows and Linux mount locations, and allow an explicit local mount path when discovery misses a custom location.
- [x] Wire local file-change notifications: Theia's file tree and file resources observe `FileService` events, the RO-Crate loader re-reads changed metadata, and the selected data-source root is watched with a 500 ms refresh debounce. A post-save check prevents an external edit within the own-write guard from being missed.
- [x] Reconcile a selected folder on workspace open, focus/resume, and a 60-second visible-app interval. Data-source watches are re-established on reconciliation; metadata is re-read even when a watcher missed an event.
- [x] Preserve local dirty-state/external-change review, retain the last good crate while the mount or streamed content is unavailable, and describe saves as local writes rather than confirmed cloud uploads.
- [x] Offer retry and folder reselection when a selected folder becomes inaccessible, while retaining its stored URI.

Code verification: `yarn build:electron:production`, the Electron bundle, all `data-sources` tests, and the focused `ro-crate-loader` tests passed. The Electron generated modules include the Drive-folder frontend and OS detection backend; the browser generated modules do not. Real macOS/Windows Drive for desktop checks in stream and mirror modes, including rename/delete, external edits, restart, sign-out, and installer handoff, remain the manual release gate in step 6.

## 4. Adapt online Drive access for the hosted browser app

- [ ] Create an institutionally owned production Google Cloud project, with managed administrators and support contacts, and a **Web application** OAuth client. Configure the production HTTPS origin and exact redirect URI; keep development credentials separate.
- [ ] Deploy the plugin's Web PKCE callback behind the RocKIT HTTPS host and route it to the initiating user's isolated instance. Code for the exact HTTPS redirect, callback listener, session cookie, state check, and PKCE is implemented; ingress/session routing is not yet deployed.
- [ ] Keep the Web client secret and refresh tokens in server-side storage and isolate all Drive operations, mounts, and account switching to the authenticated user. Code now reads the secret only at runtime, checks an instance ID, and namespaces token/account/change-cursor storage; the actual one-user-per-backend hosting boundary is undecided and must be implemented and tested.
- [x] Adapt the browser OAuth build metadata and tests from Desktop to Web client semantics. The Drive API/filesystem provider and provider-neutral `remote-storage` protocol remain in use.
- [ ] Require a production Web OAuth client ID for browser production builds, then replace the temporary production-packaging block and inspect the artifact. The metadata generator now requires the Web client ID, but the packaging block stays until isolated hosting is verified.
- [x] Re-evaluate the minimum Drive scope. Google recommends `drive.file` plus Picker for per-file access. RocKIT's recursive arbitrary-folder browsing and change polling have not been proven to work with that grant, so the current full `drive` scope remains pending a Picker prototype; see `PRODUCTION-OAUTH.md`.
- [ ] Complete Google's required branding, privacy/support information, publishing, restricted-scope verification, and any security assessment that applies to the hosted data flow.

Step 4 code verification: all 92 Google Drive provider tests and `yarn build:browser` pass, including Web callback cookie/state/PKCE, configurable callback paths, and per-instance storage isolation. The production staging guard rejects packaging even when given a syntactically valid Web client ID. The production gate is deliberate: the user has not yet selected an authenticated per-user hosting model or production HTTPS origin, so the Cloud project, live callback, cross-session isolation, and Google review cannot be completed in this checkout.

## 5. Migrate users and remove obsolete desktop credentials (implementation complete)

- [x] Make old Electron `gdrive:` mounts discoverable during upgrade, including recently opened workspaces, and guide users to choose the corresponding Drive for desktop folder. The old URI remains available when the user chooses Later or Drive for desktop is unavailable.
- [x] Clean up the legacy Electron token and connection/change metadata after a confirmed migration or explicit removal, without reading token values. The same unsuffixed secret key covers builds that used the development credential; the hosted browser's per-instance keys remain untouched.
- [x] Remove Desktop OAuth configuration from Electron staging and build paths. The old Drive plugin and its commands are absent from Electron; browser Drive commands remain in the browser plugin. The Electron migration commands are provided by `remote-storage`.
- [x] Update desktop Drive documentation with installation, stream/mirror behavior, local save status, migration, and the browser difference.

Code verification: `yarn workspace remote-storage build`, `yarn workspace data-sources build`, their unit suites (98 and 12 tests), and `yarn build:electron:production` pass. Electron staging contains eight allowlisted plugins and no browser Drive provider. The migration validates `ro-crate-metadata.json` before replacing a data source or workspace, retains recent unmigrated `gdrive:` workspaces, and keeps in-memory source state intact if storage writes fail. Real upgrades and installer flows remain manual release checks in step 6.

## 6. Verify and release

Localhost smoke check (2026-12-02): `yarn build:browser` and `yarn workspace browser-app bundle` passed. `yarn start:browser` served RocKIT at `http://127.0.0.1:3000/`. A clean Chrome session opened the recent `Spanyol` crate with its explorer, structure panel, and editor populated. The browser package needed `metadata-profile-manager` for loading and `rockit-theia-overrides` plus `ro-crate-structure-panel` for the expected default layout. The repository manager, crosswalk manager, and save extension also let the three bundled repository plugins activate. The local `.env` now has the Web client ID, secret, HTTPS redirect URI, callback port, and isolated instance ID. `yarn start:browser:oauth` now serves HTTPS on port 3000, routes the callback and `/start/*` to the loopback listener on port 3001, and routes the app to port 3002. The HTTPS workbench loaded and both route targets were checked locally. The user then confirmed successful Google OAuth, loading a Drive dataset, and saving it from the browser app. This covers one local account and dataset; it does not cover independent-user isolation or production hosting. Google Drive for desktop is not installed on this Mac, so streamed/mirrored and upgrade checks need a prepared desktop test machine.

- [ ] Add focused tests for target-specific plugin staging, browser OAuth callback/session isolation, and the local-folder change/reconciliation behavior. Update tests that assume the Drive provider is present in Electron.
- [x] Complete a single-user localhost browser smoke check: Google OAuth, open a Drive dataset, and save it (user confirmed).
- [ ] Exercise desktop on macOS and Windows with Drive for desktop in stream and mirror modes: open/add folder, edit/save, external edit, offline/reconnect, sync failure, rename/delete, and an existing `gdrive:` workspace upgrade.
- [ ] Exercise the installer handoff on macOS and Windows with Drive absent, installed but signed out, installed with a custom path, and installed with a mounted folder; verify the official page opens in the system browser and Try again returns to folder selection. Verify the Linux fallback.
- [ ] Exercise the hosted browser app with two independent users/accounts: connect, choose folder, read/write, refresh remote change, disconnect/reconnect, denied consent, expired token, and cross-session isolation.
- [ ] Inspect release artifacts: Electron has no Google Drive plugin or RocKIT Google OAuth configuration; browser has the Web client configuration and no client secret in public assets. Confirm a clean external Google account can complete consent after verification.
- [ ] Update `storage-plugins/google-drive-storage-provider/README.md`, `PRODUCTION-OAUTH.md`, `theia-extensions/data-sources/README.md`, and release documentation to reflect the shipped architecture.

## Current code map

- Shared plugin list and scripts: `package.json`, `scripts/stage-local-vscode-plugins.js`, `scripts/package-bundled-plugins.js`, `scripts/build-electron.js`.
- Electron packaging: `electron-app/package.json` (`extraResources` copies `../plugins`).
- Existing local folder entry: `theia-extensions/data-sources/src/browser/data-sources-contribution.ts` and `data-source-service.ts`.
- Existing Open Folder action: `theia-extensions/file-explorer/src/browser/navigator-widget.tsx` delegates to Theia's `WorkspaceCommands.OPEN_FOLDER`.
- Browser Drive provider, Web OAuth callback, and change tracking: `storage-plugins/google-drive-storage-provider/`.
- Provider-neutral remote behavior: `theia-extensions/remote-storage/`.

## External references for the design

- [Google Drive for desktop installation](https://support.google.com/drive/answer/10838124) and [supported operating systems](https://support.google.com/drive/answer/2375082).
- [Drive stream and mirror behavior](https://support.google.com/drive/answer/13401938).
- [Google Drive API scope and assessment requirements](https://developers.google.com/workspace/drive/api/guides/api-specific-auth).

Keep this checklist current as the refactor proceeds. Preserve unrelated work in the checkout.
