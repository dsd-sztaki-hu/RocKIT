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
- Schema.org pass-through and the selectable `ARP - ROHub` crosswalk, packaged
  in the RO-Crate metadata imported by ROHub;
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

The repository selector checks provider-managed sign-in before accepting an
operation. A signed-out/expired session or a failed status check displays an
inline error and leaves the operations window open for sign-in and retry.

The Export action packages the saved RO-Crate metadata and referenced workspace
files into a ZIP and submits it to `POST /api/ros/upload/`. The ZIP contains
the crosswalk-produced JSON-LD metadata, which ROHub imports as annotations.
ARP crates use the `ARP - ROHub` crosswalk; Schema.org crates can use No
crosswalk. Before upload, the export form prefills the mapped title and
description and requires a valid ROHub research area. The user also selects the
new Research Object's visibility (`Public`, `Private`, or `Open`) before upload.
RocKIT applies the reviewed title, description, research areas, access mode and optional editors after the
ZIP import, and sets native keywords from the mapped Schema.org values.
If local file identifiers differ from archive paths, identifiers and references
are rewritten in the packaged copy only. The workspace metadata is not changed.
Empty Dataset folders and an existing RO-Crate preview are included.

The archive is streamed to a temporary file using ZIP64-capable packaging, then
uploaded as a file-backed multipart request. This avoids buffering the full crate
in memory, but requires temporary disk space for the ZIP. Temporary archives are
removed after success or failure. RoHub's upload limits still apply.

RocKIT polls `GET /api/jobs/<job-id>/` until the import succeeds, warns, or fails.
Successful job output need not contain the RO ID. Export completes only after
the imported RO is identified and mapped native keywords are verified. Export history
is keyed by the import job and repository configuration IDs. Server job failures
are still reported.

For a public landing-page link, RocKIT reads the current user's RO list before
upload and compares it with the list after import. It accepts only one new RO
matching the owner, a known source title, and upload-time window (with a one-minute clock
margin), and uses its returned `shared_link`. The account snapshot is retried before upload; if unavailable, export stops
before creating a remote RO. After import, lookup allows up to 45 seconds and
retries temporary API failures as well as search-index delays. Failure details
are retained in export history instead of silently dropping the link. If lookup is unavailable or ambiguous,
RocKIT records `metadata-pending` and reports that the ZIP was imported but
keyword verification could not start. Check the existing import before retrying
export; do not create duplicates blindly. No import job ID
is presented as an RO ID. Existing job-only history links also use this fallback.
A timed-out job may still complete on the server; check it before uploading again.

The ZIP is imported into ROHub as a Research Object, rather than attached as a
single resource. This version does not implement import-job resumption or
external-file import.

Update is local -> the existing remote RO. It keeps the RO ID and does not
write remote metadata or payloads into the local workspace. Update requires a
confirmed RO UUID, not an import-job ID. Sync reads the linked RO's native title,
description, research areas, keywords, licence, and internal resources. Author
mapping is intentionally export-only: Sync never creates, removes, or modifies
local author entities. It downloads internal resource bytes and projects only
supported values onto the existing local graph; ROHub's generated graph is
never merged into the local crate. Complete applies the supported remote values;
Remote additions keeps
shared local entities and existing file bytes; Local additions keeps shared
remote entities and local-only entities. Complete Sync removes absent file
entities from crate metadata while retaining their workspace bytes for recovery.
ROHub generates its crate rather than serving the original uploaded metadata
file, so a live round-trip check is needed for annotations that ROHub may not
retain. External URL resources are not downloaded.

Delete uses the existing remote-deletion confirmation, then calls
`DELETE /api/ros/<ro-id>/` with the selected repository account. RocKIT waits for
the returned background job to succeed before removing the local export link
and its mapping. Workspace metadata and payload files are retained. Failed,
timed-out or unverified deletion leaves the local link intact; a 404 is reported
as an error, since it can also indicate restricted access. Job-only import
history offers only a local-removal action; it must first be linked to an actual
RO before remote deletion is offered. Unlink makes no remote changes.

The local JSON-LD context is expanded to read supported fields, including aliases
and linked profile entities. Unmapped profile terms are ignored for this native
projection, rather than rejected by strict JSON-LD safe mode; the source crate is
not rewritten. Invalid JSON-LD contexts still fail. Update compares these with ROHub's current native
values and calls only the operations that differ:

- title, meaningful description and research areas: native RO PUT;
- author associations: dedicated authors endpoint, using ROHub user IDs;
- keywords: dedicated keywords endpoint;
- licence: dedicated licence endpoint, using a catalogue ID;
- file title/description and changed bytes: resource PATCH or new-resource POST.

Unmappable licences are skipped silently during Update.
The current remote licence is retained while the other supported updates proceed.

ROHub stores SHA-256 file fingerprints in each export record's `rohubFileState`.
These values track that Research Object's verified file baseline independently
of the MD5 hashes used by other repository providers.

Authors, keywords and licence follow the local values, including removals when
those properties are absent/empty. Removing an author association does not delete
the person globally. Existing people's global profile details are not rewritten.
Update connects uniquely matching existing ROHub people by ORCID, email, or
exact name. Missing or ambiguous authors are skipped and listed in a warning
after the update completes. Add or resolve those people through ROHub's
People & organizations editor before retrying. When any author is skipped,
existing remote author associations are retained while resolved additions proceed.
All Update text/picker prompts suspend
the application load mask, restoring it after an answer, cancellation or error.

A meaningful native description and at least one valid native research area are
required. Linked profile description entities are resolved to text. Missing text
or incompatible/missing research areas are requested before any remote writes.
Research-area choices are fetched from ROHub. Other native settings, including
ownership, access mode, editors and readers, are not managed by this Update.
An existing valid native research-area choice is retained when the local profile
uses a classification vocabulary that cannot be mapped to ROHub's choices.

Native core fields are read back before author/file changes continue. Native
associations and the generated RO-Crate are also checked before file uploads;
a successful HTTP response alone never marks an export successful. Changed files
are verified through resource metadata, downloaded bytes and the generated crate.
If ROHub's generated crate still shows stale authors/other supported values, the
operation reports the mismatch and leaves the export unverified.

Arbitrary annotation/custom-property updates are not implemented by this version.
The earlier graph-replacement writer, RDF parser and graph caches have been
removed. The JSON-LD processor remains necessary for profile-aware field reading.
No crosswalk, new RO, reserved metadata/preview upload, or file-ID mapping is used.
ROHub generates the root metadata/preview files itself. Update reconciles uploaded
payload resources with the local File entities. It adds missing files, replaces
changed bytes, and deletes remote payload files absent from the local crate.
Resource deletions are verified against both the resource list and generated
RO-Crate before the file baseline advances.

Successful ZIP imports/verified updates store file SHA-256 fingerprints in their
export-log record (`rohubFileState`). Unchanged local files use this baseline to
avoid downloading every remote payload. Older file baselines are migrated; stale
graph/metadata-cache fields are removed. Native metadata is always compared with
the current server state. The API is not transactional; a failure can leave some
changes applied, but the successful file baseline advances only after verification.
Retry reads current native values again and can repeat earlier file replacements.

The published plugin bundles its ZIP dependency. Build it with `yarn build` or
package it with `yarn package:vsix`.
