# Remote RO-Crate Conversion

Provides a RocKIT command for converting remote RO-Crate file and dataset IDs
to local workspace IDs.

The extension contributes **Convert Remote RO-Crate IDs to Local IDs** to the
Edit menu. It reads the open workspace's `ro-crate-metadata.json`, rewrites
eligible file and dataset IDs to local paths and updates references. For ARP
RO-Crates, it also stores export mapping state in `.rockit`.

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
