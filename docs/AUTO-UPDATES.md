# RocKIT desktop updates

RocKIT checks the latest public GitHub release at startup and through **Help → Check for Updates**. When a newer version is available, **Install update and restart** downloads the matching installer and restarts the packaged app. Download progress and failures appear in the update dialog. On the first launch after an upgrade, RocKIT confirms the version now running.

## Release requirements

Build each platform with the `electron-app/package.json` electron-builder configuration. Publish the generated installers **and update metadata** to the same public `dsd-sztaki-hu/RocKIT` GitHub release:

| Platform | Required release assets |
| --- | --- |
| Windows | NSIS `.exe`, `latest.yml`, associated blockmaps |
| Linux | `.AppImage`, `.deb`, `latest-linux*.yml`, associated blockmaps |
| macOS | `.dmg`, `.zip`, `latest-mac.yml`, associated blockmaps |

Keep the generated asset names and checksums intact. The macOS application must be code signed; the updater uses the ZIP artifact and the installed application's signing identity must match. A DEB installation may request system authentication. An AppImage must be in a writable location for replacement.

The current 1.1.0 GitHub release has installers but no update metadata. Existing installations also lack this updater, so they require one manual upgrade to a release containing this code. Subsequent upgrades can run in the app, provided each new release includes the metadata above. Test an upgrade between two packaged versions on each operating system before publishing it broadly.
