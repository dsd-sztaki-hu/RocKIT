# Save RO-Crate

Provides RocKIT save commands and persistence services for RO-Crate workspaces.

The extension contributes the **Save RO-Crate** command and integrates with
Theia's save handling. It writes `ro-crate-metadata.json`, generates
`ro-crate-preview.html`, persists `.rockit` ignored rules, and coordinates
application state updates while saving.

## Development

```bash
yarn workspace save-ro-crate build
yarn workspace save-ro-crate test
```

## Authorship

This package is maintained by SZTAKI, Department of Distributed Systems
(<https://dsd.sztaki.hu>).

Contact: [rockit@dsd.sztaki.hu](mailto:rockit@dsd.sztaki.hu).

Individual contributors are listed in `package.json`.

## License

This package is licensed under the Apache License, Version 2.0. See
[LICENSE.md](../../LICENSE.md) for details.
