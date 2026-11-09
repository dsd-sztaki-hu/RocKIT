# Data Sources

Provides RocKIT data source registration and Google Drive RO-Crate workspaces
for Theia extensions.

The extension contributes an "Add New Data Source" command for local and Google
Drive folders and stores selected folder URIs in Theia workspace storage so
other RocKIT extensions can access the configured data source roots. Google
Drive folders are mounted through the `gdrive:` virtual filesystem and are not
downloaded eagerly. Files and recursively expanded folders can be dragged from
these sources into the structure of an already open RO-Crate.

For every mounted Google Drive root, including added data sources, the extension
records a Drive Changes API cursor with its initial tree snapshot. Periodic
refreshes advance each cursor and only rescan a mounted folder when a change
affects an item in its tree or adds an item to one of its folders. Unrelated
Drive activity does not trigger a recursive folder scan.

Tree snapshots use Google Drive file IDs as their primary identity and Drive
versions as revisions. Renames and moves are therefore reported as identity-
preserving moves by the sync layer; the filesystem provider also emits the
delete/add URI notifications required by Theia's explorer API.

The Drive status-bar item shows the most recent successful check time. Clicking
the connected status runs an immediate cursor refresh for every mounted Drive
root; automatic refreshes continue to run once per minute. A refresh never
reads a newer `ro-crate-metadata.json` over dirty local metadata. Instead it
offers a read-only three-way merge preview in the open editor. The preview
stays dirty until the user saves it; the user can also reload and discard
local edits.

When `ro-crate-metadata.json` changes locally and in Drive from the same
last-read version, the preview and save use a three-way JSON merge. Object
properties and JSON-LD entities with stable `@id` values are merged when their
changes do not overlap. If both sides
edit the same field (or an edit conflicts with a deletion), the save dialog
lists the conflicting JSON paths and asks whether to keep the local or Drive
version. Other file types retain the normal whole-file conflict prompt.

RocKIT requests the Google Drive `drive` scope because a mounted folder is a
read/write workspace whose existing files can be updated recursively. The
`drive.file` scope alone cannot update arbitrary existing files discovered by a
custom folder browser. Configure the OAuth consent screen to allow
`https://www.googleapis.com/auth/drive`. Sessions created with the older
read-only scope are detected and must reconnect once to approve write access.

## Sync review UX

When Drive and local metadata have both changed, RocKIT opens a dockable Google
Drive Changes panel. It shows field-level before, Drive, local, and combined
values without changing the open editor or authorizing Save. Overlapping fields
are marked as conflicts and require an explicit **Keep local** or **Use Drive**
choice for each field. The review also supports bulk choices, custom JSON values,
and item-level selection for conflicting lists. It summarizes the decisions,
validates the resolved RO-Crate structure before Apply, and carries forward only
decisions that remain compatible if Drive changes again. Applying the combined
preview loads it into the editor as a dirty crate; the user can inspect and edit
it before explicitly saving it to Drive. The reviewed Drive revision is checked
again before both Apply and Save.

## Google OAuth development configuration

Copy `.env.example` to `.env` at the repository root and configure the secrets
for the two Google OAuth clients:

```dotenv
ROCKIT_GOOGLE_OAUTH_CLIENT_SECRET=<desktop-client-secret>
ROCKIT_GOOGLE_OAUTH_BROWSER_CLIENT_SECRET=<web-client-secret>
```

For local browser development, add this exact authorized redirect URI to the
Google Web OAuth client:

```text
http://localhost:3000/oauth/google-drive
```

For a deployed browser instance, register the corresponding callback resolved
from the application base URL (for example,
`https://example.org/rockit/oauth/google-drive`). The Web OAuth client secret is
read only by the RocKIT backend; it is not included in the browser bundle.

## Development

```bash
yarn build
```

## Authorship

This package is maintained by SZTAKI, Department of Distributed Systems
(<https://dsd.sztaki.hu>).

Contact: [rockit@dsd.sztaki.hu](mailto:rockit@dsd.sztaki.hu).

Individual contributors are listed in `package.json`.

## License

This package is licensed under the Apache License, Version 2.0. See
[LICENSE.md](../../LICENSE.md) for details.
