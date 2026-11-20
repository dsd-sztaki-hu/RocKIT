# RocKIT ROHub repository provider

This extension registers ROHub as a repository provider in RocKIT. The initial
implementation covers connection authentication, validation, linking a local
RO-Crate to an existing ROHub Research Object, and native RO-Crate ZIP export.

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

The Export action packages the saved RO-Crate metadata and referenced workspace
files into a ZIP and submits it to `POST /api/ros/upload/`. Metadata is included
inside the crate; no static dataset-creation metadata or crosswalk is applied.
If local file identifiers differ from archive paths, identifiers and references
are rewritten in the packaged copy only. The workspace metadata is not changed.
Empty Dataset folders and an existing RO-Crate preview are included.

The archive is streamed to a temporary file using ZIP64-capable packaging, then
uploaded as a file-backed multipart request. This avoids buffering the full crate
in memory, but requires temporary disk space for the ZIP. Temporary archives are
removed after success or failure. RoHub's upload limits still apply.

RocKIT polls `GET /api/jobs/<job-id>/` until the import succeeds, warns, or fails.
A successful job is recorded as a successful export even if its output only says
`Task done successfully`. Export does not require a Research Object ID or download
metadata afterward, create entity mapping files, or use crosswalks. Export history
is keyed by the import job and repository configuration IDs. Server job failures
are still reported.

For a public landing-page link, RocKIT reads the current user's RO list before
upload and compares it with the list after import. It accepts only one new RO
matching the owner, crate title, and upload-time window (with a one-minute clock
margin), and uses its returned `shared_link`. The API lookups are time-limited and
briefly retried for search-index delays. If lookup is unavailable or ambiguous,
export remains successful and the link simply says `Open ROHub`. No import job ID
is presented as an RO ID. Existing job-only history links also use this fallback.
A timed-out job may still complete on the server; check it before uploading again.

The ZIP is imported into RoHub as a Research Object, rather than attached as a
single resource. Native metadata interpretation and access permissions follow
RoHub's importer behavior. This version does not implement import-job resumption,
update, synchronization, external-file import, or crosswalk mapping.

The published plugin bundles its ZIP dependency. Build it with `yarn build` or
package it with `yarn package:vsix`.
