# RocKIT ROHub repository provider

This extension registers ROHub as a repository provider in RocKIT. The initial
implementation covers connection authentication, validation, linking a local
RO-Crate to an existing ROHub Research Object, and a basic file-by-file export.

Authentication follows the public CLI flow documented and implemented by the
official ROHub Python client:

- a RocKIT-native credentials dialog;
- Keycloak password grant using the `rohub2020-public-cli` public client;
- access and refresh tokens stored in VS Code secret storage;
- automatic access-token refresh;
- authenticated validation through `users/whoami/`;
- Research Object UUID/URL parsing and authenticated link preview;
- support for ROHub editing-wizard URLs using the `?ro=<UUID>` query parameter;
- conservative local-to-remote file entity mapping persisted in `.rockit`;
- linked Research Objects listed beneath their configured repository in RocKIT;
- explicit sign-out and secret removal.

The user's password is submitted directly to the configured Keycloak token
endpoint and is never persisted by RocKIT. Browser-based EGI Check-in requires
an authorization-code/PKCE client and redirect URI registered by ROHub, so it is
outside this first authentication implementation.

The default API base URL is `https://api.rohub.org/api/`. RocKIT also accepts
`https://api.rohub.org` and adds the `/api/` path automatically. The standard
portal URLs `https://www.rohub.org/` and `https://rohub.org/` are mapped to the
official API host, so existing connections using the public portal URL continue
to work.

Run the focused tests with `yarn test` in this directory.

The Export action currently creates a private Research Object with static metadata:
`RocKIT test export`, description `Test Research Object exported from RocKIT.`,
research area `Biology`, and type `Basic Research Object`. This is a development
implementation; it does not translate local metadata or use a crosswalk yet.

The exporter creates folders, uploads referenced workspace files individually, and
also uploads the original `ro-crate-metadata.json` as an ordinary resource. That file
preserves the original metadata for inspection; uploading it does not apply its
properties to ROHub's native metadata fields. File uploads use file-backed Blobs
and multipart requests rather than buffering all payloads or creating a ZIP.

Returned Research Object, folder, and resource identifiers are saved incrementally
in `.rockit/<mapping>.json`. The export log records the selected repository config
ID and includes failed exports with their completed mappings. Upload progress is
shown through RocKIT's repository progress UI. This version does not implement
resuming, update, synchronization, external-file import, or crosswalk mapping.
