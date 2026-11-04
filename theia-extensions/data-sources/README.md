# Data Sources

Provides RocKIT data source registration and Google Drive RO-Crate workspaces
for Theia extensions.

The extension contributes an "Add New Data Source" command for local and Google
Drive folders and stores selected folder URIs in Theia workspace storage so
other RocKIT extensions can access the configured data source roots. Google
Drive folders are mounted through the `gdrive:` virtual filesystem and are not
downloaded eagerly. Files and recursively expanded folders can be dragged from
these sources into the structure of an already open RO-Crate.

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
