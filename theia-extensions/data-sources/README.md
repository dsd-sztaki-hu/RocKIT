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
