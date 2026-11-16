# Google Drive production OAuth release checklist

RocKIT uses an OAuth 2.0 **Desktop app** public client with PKCE and a loopback
redirect. A desktop client ID is public build configuration, not a secret. Do
not package a client secret in the storage plugin.

The current development credential still requires its Google-generated client
secret during token exchange. Local development reads it at runtime from
`ROCKIT_GOOGLE_OAUTH_CLIENT_SECRET` in the repository `.env`; the value is not
copied into generated OAuth metadata, the staged plugin, or the VSIX. Replace
this compatibility credential with a public Desktop client before release.

The plugin currently requests `https://www.googleapis.com/auth/drive` because
it browses and synchronizes arbitrary user-selected Drive folders. Google
classifies this as a restricted scope. Publishing the application for arbitrary
Google Accounts therefore requires Google's restricted-scope verification.

## One-time production project setup

- [ ] Create a production Google Cloud project separate from development and
  testing projects.
- [ ] Keep current project owners, editors, and support contacts on the project.
- [ ] Enable the Google Drive API.
- [ ] Configure the OAuth audience as external unless deployment is restricted
  to one Google Workspace organization.
- [ ] Configure the RocKIT application name, support email, owned homepage,
  privacy-policy URL, terms URL, and authorized domains.
- [ ] Add exactly `https://www.googleapis.com/auth/drive` under Data Access and
  document why folder browsing, edits, rename/move detection, and synchronization
  require it.
- [ ] Create an OAuth client of type **Desktop app** and record its public client
  ID in the release system as `ROCKIT_GOOGLE_OAUTH_PRODUCTION_CLIENT_ID`.
- [ ] Confirm the production Desktop client accepts PKCE token exchange without
  `ROCKIT_GOOGLE_OAUTH_CLIENT_SECRET`.

Google's current production guidance requires separate deployment projects and
accurate production branding:

- <https://developers.google.com/identity/protocols/oauth2/production-readiness/policy-compliance>
- <https://developers.google.com/identity/protocols/oauth2/policies>

Drive scope classifications and narrower-scope alternatives are documented at:

- <https://developers.google.com/workspace/drive/api/guides/api-specific-auth>

## Reproducible release build

Set the production Desktop client ID in the release environment, then run:

```sh
export ROCKIT_GOOGLE_OAUTH_PRODUCTION_CLIENT_ID="<desktop-client-id>"
yarn build:electron:production
yarn package:bundled-plugins:production
```

The macOS distribution scripts run the production staging guard again before
Electron Builder:

```sh
yarn workspace electron-app dist:mac:x64
yarn workspace electron-app dist:mac:arm64
```

Windows and Linux release jobs must likewise run
`yarn build:electron:production` before invoking Electron Builder. Production
staging fails if the production client ID is absent or malformed.

Inspect the generated VSIX metadata without exposing tokens:

```sh
unzip -p \
  dist/storage-plugins/SZTAKI-DSD.google-drive-storage-provider-1.0.0.vsix \
  extension/src/google-drive-oauth-build.json
```

Expected properties are:

- `build` is `production`;
- `clientIdSource` is `ROCKIT_GOOGLE_OAUTH_PRODUCTION_CLIENT_ID`;
- `clientIdFingerprint` matches the release record; and
- the metadata contains no client secret, access token, or refresh token.

Development commands generate the same metadata with `build` set to
`development` and the development Desktop client ID. This prevents VS Code's
runtime extension mode from silently selecting an OAuth project.

## Google publication and verification

- [ ] Change the production project's publishing status to **In production**.
- [ ] Prepare scope justification, a demonstration video, reviewer instructions,
  and any test account or release artifact Google requests.
- [ ] Submit brand and restricted-scope verification in the OAuth consent-screen
  workflow.
- [ ] Complete any security assessment Google determines is required for the
  application's handling of restricted Drive data.
- [ ] Respond to verification email from Google and record the approval date.
- [ ] Test a clean production build with a Google Account that is not a
  development test user: connect, select a folder, read, write, refresh a remote
  change, disconnect, and reconnect.
- [ ] Confirm the consent screen shows the approved RocKIT brand and no
  unverified-app warning.

Google documents publishing status and verification here:

- <https://support.google.com/cloud/answer/15549945>
- <https://support.google.com/cloud/answer/13463073>

## Release record

Record these values with each production release:

- Google Cloud production project ID;
- Desktop client ID fingerprint from the generated metadata;
- OAuth verification approval date and approved scopes;
- RocKIT version and VSIX checksum; and
- the account and date used for the clean-account smoke test.
