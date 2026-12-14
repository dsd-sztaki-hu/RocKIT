# Data Sources

Provides provider-neutral RocKIT data-source registration for Theia extensions.

## Package boundary

`data-sources` owns only the provider-neutral mounted-source list, local-folder
selection, the generic **Add Data Source** entry point, and the contract used by
the file explorer. Source types register themselves with
`DataSourceTypeRegistry`; the picker renders the current registrations instead
of hardcoding its choices.

The built-in Google Drive implementation and the provider-neutral RO-Crate
merge engine live in the `remote-storage` Theia extension during Phase A. The
Drive implementation later moves into a storage-provider plugin, while merge
and conflict-resolution behavior remains in provider-neutral core code.

Dependency direction is deliberately one way: `data-sources` must not import
`remote-storage` or a vendor provider. Remote-storage integrations may depend on
the generic registry exposed by `data-sources`. This rule prevents a package
cycle when other storage providers are added.

The extension contributes the generic **Add New Data Source** command and a
local-folder source type. It stores selected source URIs in Theia workspace
storage so the file explorer and provider integrations can access the mounted
roots. Provider packages register additional source types through
`DataSourceTypeRegistry`.

## Google Drive folders in the desktop app

On macOS and Windows, install and sign in to [Google Drive for desktop](https://support.google.com/drive/answer/10838124). In RocKIT, choose **File → Open from Remote → Google Drive…** to open a synced folder as a workspace, or **File → Add Data Source → Google Drive…** to add a single file or folder as a data source. RocKIT starts the picker in a detected Drive mount, including macOS CloudStorage and Windows streamed drive letters or the usual mirrored folder. If several mounts are found, choose one first. Workspace selection remains folder-only. The command palette's **Connect Google Drive folder…** action also offers a choice between the two uses. If Drive for desktop is missing on macOS or Windows, RocKIT opens Google's installation guide.

On Linux, Google does not provide Drive for desktop. Mount Google Drive through your desktop environment, rclone, or another filesystem tool, then select a file or folder from that local mount as a data source. RocKIT detects common GVfs and named mount locations. On any platform, set `ROCKIT_GOOGLE_DRIVE_MOUNT_PATH` in `.env` to an absolute mounted folder path when automatic detection misses a custom location. The location must be available as a local filesystem path; the browser app remains the option for direct online Drive access without a mount.

Drive for desktop can **stream** files on demand or **mirror** them locally. In stream mode, wait for an offline or still downloading file to become readable before opening it. In either mode, RocKIT writes to the local filesystem; a successful save does not confirm that Google Drive uploaded the change. Check Drive for desktop for upload errors and cloud sync status. Google Docs, Sheets, and Slides shortcuts are links to browser editors, not ordinary editable RO-Crate files; export them before selecting a single file.

For a Drive folder opened as a workspace, RocKIT watches `ro-crate-metadata.json` and checks it again when the window regains focus and about once per minute. A changed file opens the same three-way RO-Crate review used by online remote storage, including field and list conflict choices. Before every Save, RocKIT reads the mounted metadata again and scans the folder for unignored files missing from the RO-Crate. Select which new files to include; the selected descriptions are written with that Save. If metadata changed, review and apply the merge before trying Save again. Drive for desktop synchronizes that local write with the cloud separately; its folder can temporarily lag behind the online version or contain a Drive sync conflict copy. RocKIT cannot force Drive for desktop to download the newest cloud state on demand.

When upgrading an older desktop version that used a `gdrive:` workspace or data source, use **Migrate old Google Drive folder…**. Select the corresponding local folder and confirm the mapping. RocKIT checks that its `ro-crate-metadata.json` is readable before replacing the old location, and keeps the old URI in migration history. If Drive for desktop is not ready, choose **Later** and retry after signing in. The browser app continues to use its online Drive provider and Web OAuth flow.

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
