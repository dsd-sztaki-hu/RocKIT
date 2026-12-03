## Preview the README

From the repository root, start the local README preview:

```sh
node readme-assets/preview-server.js
```

Open [http://127.0.0.1:58040/](http://127.0.0.1:58040/) in a browser. The preview
renders the current `README.md` and serves its images from `readme-assets/`;
refresh the page after editing the README. Stop the server with **Ctrl+C** in
the terminal. It listens on localhost only. To use a different port, set
`ROCKIT_README_PREVIEW_PORT`, for example:

```sh
ROCKIT_README_PREVIEW_PORT=58041 node readme-assets/preview-server.js
```

## Build from source

Please install all necessary [prerequisites](https://github.com/eclipse-theia/theia/blob/master/doc/Developing.md#prerequisites).

## Building the application and running the Electron
1. yarn
2. yarn build:browser
3. yarn build:electron
4. yarn start:electron

The browser and Electron build/start scripts automatically download pinned
extensions for media/PDF previews, JSON language support, and CSV/TSV editing
into the ignored `plugins/` directory. To refresh external plugins
without building the applications, run:

    yarn download:plugins:electron
    yarn download:plugins:browser

`yarn download:plugins` defaults to the Electron set. Browser staging adds the
Google Drive provider; Electron staging removes it. Electron packaging copies
only an allowlisted set from `dist/electron-plugins`, so browser-only plugins
cannot be included by a stale shared `plugins/` directory. A single
click opens the appropriate preview/editor automatically, including media, PDF,
and an editable CSV/TSV table UI. JSON and JSON-with-comments files receive syntax
highlighting, validation, formatting, and schema-aware completion. Double-clicking
a described file still opens its ReCrate entity editor.

React Grab is disabled by default so it does not intercept normal selection and
copy shortcuts. Developers can opt in with the
`rockit.developer.reactGrab.enabled` preference in a development build.

## Running tests

Run tests from the repository root:

    yarn test:unit
    yarn test:unit --coverage
    yarn test:integration
    yarn test:integration --coverage
    yarn test:integration:mcp

For the crosswalk tests Python dependency is required, yarn doesn’t install Python dependencies. Below is how to run the tests using virtual environment:
          
    .\.venv-crosswalk\Scripts\Activate.ps1
    yarn test:crosswalk
    deactivate

Unit tests cover isolated logic and components. Integration tests cover RocKIT
workflows and filesystem boundaries; the MCP command runs its existing protocol
and lifecycle tests. Coverage commands print a summary table and create HTML
reports in the corresponding `coverage` directories.

Repository tests are included in `yarn test:unit` and can also be run separately:

    yarn test:data-repository-manager
    yarn test:repository-plugins
    yarn --cwd repository-plugins/arp-repository-provider test
    yarn --cwd repository-plugins/dataverse-repository-provider test
    yarn --cwd repository-plugins/zenodo-repository-provider test

Package the bundled repository providers as locally installable VSIX files with:

    yarn package:bundled-plugins:electron

Package browser providers, including Google Drive, with:

    yarn package:bundled-plugins:browser

Repository packages are written to `dist/repository-plugins`; remote-storage
packages are written to `dist/storage-plugins`. In RocKIT, open the Extensions
view, choose **Views > Install from VSIX...**, and select the desired file. The
provider activates after RocKIT reloads the extension host. Providers listed in
`rockitBundledPlugins` are staged for both targets; `rockitBrowserPlugins` are
staged only for browser builds. Both `yarn build:electron` and
`yarn rebuild:electron` regenerate the Electron repository VSIX files. A
successful package replaces the same-version file and removes older versions of
that provider from its output directory. `yarn package:repository-plugins`
remains as a compatibility alias for the generic packaging command.

Electron production builds no longer require a RocKIT Google OAuth client ID.
Older Electron `gdrive:` workspaces and data sources are migrated with **File →
Migrate old Google Drive folder…**. The user selects a readable local RO-Crate
folder exposed by Google Drive for desktop; RocKIT retains the old URI in local
migration history. The old desktop token and connection metadata are removed
after migration, or through **Remove old RocKIT Google Drive authorization…**.
The browser Drive provider uses a Web OAuth client, an HTTPS callback routed to
its isolated plugin host, and server-only runtime credentials. Browser builds
without a development Web client ID cannot connect Drive. Production browser
packaging remains blocked until authenticated per-user backend isolation is
implemented and tested. See
`storage-plugins/google-drive-storage-provider/PRODUCTION-OAUTH.md` for the
deployment contract and release gate.

For a single-user browser development instance, add the keys in `.env.example`
to the ignored `.env` file (or copy the example if `.env` does not exist) and
fill in the Google **Web application** OAuth client ID,
client secret, exact HTTPS redirect URI, local callback port, and a stable
instance ID. The staging script reads the public client ID from `.env` when it
builds the browser Drive plugin; the backend reads the remaining values at
startup. Register the same redirect URI in Google Cloud. For local Drive sign-in,
use the example redirect URI and callback port, then run `yarn build:browser`
and `yarn start:browser:oauth`. This starts the app backend on HTTP port 3002 and
an HTTPS entry on port 3000. The entry routes the callback and sibling
`/start/*` path to the plugin's loopback port 3001. Open
`https://localhost:3000/` and accept the local development certificate warning
if your browser shows one. The certificate is stored under
`~/.rockit/dev-certs/`; it is generated for local development only.
`yarn start:browser` selects the same HTTPS entry automatically when the local
OAuth redirect URI in `.env` starts with `https://localhost:3000/`. Without that
setting, it serves plain HTTP on port 3000.
If the browser bundle is already built, restart `yarn start:browser` after
changing the client ID; its staging step regenerates the plugin metadata.
An API key alone cannot authorize a user's Google Drive.

Electron E2E tests use Playwright and require a built application:

    yarn build:electron
    yarn test:e2e

The E2E commands install Playwright's FFmpeg executable for video recording
automatically. The first run needs network access; subsequent runs reuse the
cached executable. A missing FFmpeg executable can leave Electron's window blank.

E2E sessions load only the plugins declared in this checkout's `package.json`,
copied into a temporary plugin directory. Extra plugins left in `plugins/` by
another branch are excluded so they cannot affect the tests.

History workflows select Undo and Redo through the command palette so the tests
work with keyboard layouts such as Hungarian QWERTZ. During test shutdown,
unsaved changes in temporary workspaces are discarded after assertions and
failure artifacts have completed.

Use `yarn test:all` for unit, integration, MCP, and crosswalk tests. It does not
run Electron E2E tests. CI runs the test layers in separate jobs and uploads
coverage or Playwright failure artifacts. Crosswalk checks require an explicit
decision for every target field, including an omission with a reason when no
verified equivalent exists. Crosswalk failures stop the job.

## Building and packaging the standalone RO-Crate MCP server

The RO-Crate MCP server can be built as a standalone npm CLI package without
building the full Electron application.

From the repo root:

    yarn build:rocrate-mcp-standalone

This creates a publishable package directory at:

    theia-extensions/rocrate-mcp-server/dist/npm

To create the npm tarball:

    yarn pack:rocrate-mcp-standalone

The tarball is written to:

    theia-extensions/rocrate-mcp-server/arpproject-vibearp-mcp-<version>.tgz

For example, if the MCP package version is `1.2.0`, install the local tarball
from the repo root with:

    npm install -g ./theia-extensions/rocrate-mcp-server/arpproject-vibearp-mcp-1.2.0.tgz

To publish the standalone MCP server to npm, publish the generated package
directory, not the raw workspace package:

    cd theia-extensions/rocrate-mcp-server/dist/npm
    npm publish --access public

After publishing, users can install and run it with:

    npm install -g @arpproject/vibearp-mcp
    rocrate-mcp-server

To install the MCP server into a detected coding agent, run:

    rocrate-mcp-server -i

Use the up/down arrows or an agent number to select the target. The installer
shows the exact MCP section and destination before confirmation; pressing Enter
accepts the default yes. To select an agent explicitly, for example:

    rocrate-mcp-server -i codex

Supported IDs are `codex`, `claude`, `opencode`, `kilo`, `roo`, `gemini`, and
`qwen`. The generated configuration connects through the shared per-user
RockIT socket at `~/.rockit/rocrate-mcp-server.sock`.

The standalone package bundles the internal workspace code needed by the MCP
server. The normal Theia/Electron build still uses the workspace package and
its `lib/` output.

### Configuring Theia backend memory

Set `ROCKIT_MEMORY_LIMIT_MB` to increase the V8 old-generation heap limit of the
Theia backend Node.js process. The value is in MiB. For example, a value of
`8192` results in a total backend V8 heap limit of approximately 8240 MiB.

This is an upper limit, not a memory reservation. The backend consumes memory
gradually as needed. When the variable is not set, the Node.js default is used.

The Electron renderer also receives the requested setting, but Electron 37
currently caps its effective JavaScript heap at approximately 3586 MiB. Setting
`ROCKIT_MEMORY_LIMIT_MB` to `8192` therefore increases the backend limit but does
not increase the renderer beyond that cap. Each process has a separate heap.

PowerShell:

    $env:ROCKIT_MEMORY_LIMIT_MB="8192"
    yarn start:electron

Command Prompt:

    set ROCKIT_MEMORY_LIMIT_MB=8192
    yarn start:electron

Linux/macOS:

    ROCKIT_MEMORY_LIMIT_MB=8192 yarn start:electron

## Working on `recrate` (vendored in `dev-packages/recrate`)

### One-time setup

If `recrate` is checked in as a git submodule, initialize it after cloning:

    git submodule update --init --recursive

Install workspace dependencies from the repo root:

    yarn

### Build / run / test `recrate`

From the repo root you can use the convenience scripts:

    yarn recrate:build
    yarn recrate:dev
    yarn recrate:test

Notes:
- `@arpproject/recrate` exports built artifacts from `dist/`, so `recrate:build` must be run at least once after fresh installs.
- Even if the upstream `recrate` project uses npm, running it via `yarn workspace` works fine in this monorepo because Yarn workspaces manage the dependencies.

### Publish a new `recrate` version to npm

Publishing is still done from inside the `recrate` package directory, but you can run it from the repo root:

    yarn recrate:publish

Typical release flow:
1. Commit and push changes in `dev-packages/recrate` to the upstream git repository.
2. Bump the version in `dev-packages/recrate/package.json`.
3. Run `yarn recrate:publish` (requires npm authentication).
4. Commit the updated submodule pointer in this repository (so this repo points at the released commit).

Authentication note:
- If your company GitLab uses AAI/SSO for the web UI, git operations typically use SSH keys or tokens. For submodules, SSH URLs are usually the most reliable.


## Developing with the Electron example

Start watching all packages, including `electron-app`, of your application with

    yarn watch:electron

and run the Electron with

    yarn start:electron

By doing this the changes are automatically reflected in the Electron window after refreshing (ctrl+r) the application.

## How to create a new extension

To create new extensions we use the [Theia generator](#https://github.com/eclipse-theia/generator-theia-extension) package, this has to be installed as a first step.
  
    npm install -g yo generator-theia-extension

Then these are the steps to create a new extension:
1. Run `yo theia-extension --skip-install`
2. Select the extension type.
3. Enter the extension name.
4. The generator will ask you a few other questions about overwriting certain files (package.json, README, etc.), press "n" for all of them.
5. The generator will create a new folder with the extension name and add some files inside.
6. Move this folder to the `theia-extensions` folder where we keep all our custom extensions.
7. Because we skipped the overwrites (it would mess up our package.json and other files), we need to add the new extension to the correct places. Open the electron-app's package.json and add the extension to the `dependencies` section by typing the extension name and version number (it can be checked in the extension's package.json, but it is generally 1.0.0 so the inserted part would look like "<extension-name>": "1.0.0"). (The nex extension does NOT have to be added to the root package.json file, because it is in the theia-extensions folder folder, and that is already added to the workspace)
8. Run `yarn` to install all dependencies.

### react-grab support

https://github.com/aidenybai/react-grab has been added via the `react-grab` extension. 

The UI part works
with cmd+c, but it doesn't collect the React specific file paths, only the
HTML selection. So, this is of minimal use for now.

## Contact

Contact the RocKIT team at [rockit@dsd.sztaki.hu](mailto:rockit@dsd.sztaki.hu).

## License

RocKIT is licensed under the Apache License, Version 2.0. See [LICENSE.md](LICENSE.md) for details.

Additional attribution and bundled third-party component information is available in
[NOTICE](NOTICE) and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
