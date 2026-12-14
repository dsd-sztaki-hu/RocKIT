# Hosted browser Google Drive OAuth release contract

RocKIT's browser Drive provider uses a Google OAuth **Web application** client.
Electron excludes the provider and needs no RocKIT Google OAuth credential. The
browser Web client ID is public build metadata; the Web client secret is read
only by the backend plugin host at runtime.

**Release gate:** Browser production packaging remains blocked while the
authenticated, one-user-per-instance hosting boundary is undecided. Setting an
instance ID in an environment variable does not create that boundary. Do not
expose a shared Theia backend/plugin host to multiple users with this provider.

## Required hosting boundary

- Authenticate each RocKIT browser user before access to Theia HTTP, WebSocket,
  plugin-host, or OAuth routes. Do not leave a direct backend port reachable.
- Run a separate backend, plugin host, persistent data directory, and SecretStorage
  for each authenticated user. Keep routing sticky to that user's instance.
- Route the configured public HTTPS callback path and its sibling `start/*`
  path to the **same user's plugin host** on its local callback port. With the
  recommended callback path, those are `/oauth/google-drive/callback` and
  `/oauth/google-drive/start/*`. Preserve `Cookie` and query parameters. The
  plugin binds that port to `127.0.0.1`; never publish it directly.
- Route the top-level RocKIT origin to the user's normal browser instance. The
  callback redirects there after a successful token exchange.
- Use one stable public HTTPS origin and one exact redirect URI registered in
  Google Cloud. Both the origin and callback path are configurable. Keep the
  selected URI stable across deployments so Google registration and proxy
  routing can be audited.
- Use a unique, stable `ROCKIT_BROWSER_ISOLATED_INSTANCE_ID` for each user's
  isolated instance. RocKIT hashes it into token, account, and change-cursor
  storage keys as a defense against accidental storage sharing. It is not a
  substitute for authentication or backend isolation.
- Do not log OAuth callback query strings, authorization codes, or tokens in the
  ingress, application, or plugin-host logs. Apply HTTPS and normal session
  cookie protections to the public host.

The provider opens a public sibling `start/<random>` URL.
That endpoint sets a short lived `HttpOnly; Secure; SameSite=Lax` cookie and
redirects to Google. The callback requires both that cookie and the pending
random OAuth `state`; the server-side plugin host retains the PKCE verifier.
The code is exchanged using the server-only Web client secret. A successful
callback redirects to the RocKIT origin without the authorization code in the
URL. Pending authorization expires after five minutes.

## Build and runtime configuration

Browser development builds may be made without Google credentials, but their
Drive provider cannot connect until a Web client is configured. A production
browser build requires the public Web client ID:

```sh
export ROCKIT_GOOGLE_OAUTH_PRODUCTION_WEB_CLIENT_ID="<web-client-id>"
```

For browser development, set
`ROCKIT_GOOGLE_OAUTH_DEVELOPMENT_WEB_CLIENT_ID` to a separate Web client ID.
At runtime, each isolated user instance needs:

```sh
ROCKIT_GOOGLE_OAUTH_WEB_CLIENT_SECRET="<server-only-secret>"
ROCKIT_GOOGLE_OAUTH_WEB_REDIRECT_URI="https://<owned-host>/oauth/google-drive/callback"
ROCKIT_GOOGLE_OAUTH_WEB_CALLBACK_PORT="<local-port>"
ROCKIT_BROWSER_ISOLATED_INSTANCE_ID="<unique-user-instance-id>"
```

The redirect URI must match the Google Cloud Web client's authorized redirect
URI exactly. The plugin validates HTTPS, a non-root callback path, the local
listener port, and the presence
of the secret and instance ID before activating Drive. The public plugin build
metadata includes the Web client ID and its fingerprint, but no secret, token,
callback port, or instance ID. The runtime plugin API also excludes those
internal fields.

Current `stage:local-plugins:production` and
`package:bundled-plugins:production` retain their browser release block. Remove
it only after the hosting boundary above is implemented and the two-user test
in the refactor plan passes. Do not work around the gate by staging a
development VSIX in production.

## Google Cloud and consent work

- [ ] Create an institutionally owned production project in the SZTAKI Google
  Cloud Organization with multiple managed administrators and a support contact.
- [ ] Enable the Drive API, create an external OAuth consent configuration, and
  register the owned HTTPS origin and exact Web redirect URI.
- [ ] Add official RocKIT branding, homepage, privacy policy, terms, support
  email, authorized domain, and the actual scopes used by the provider.
- [ ] Publish and complete Google's applicable verification and security
  assessment before inviting arbitrary external Google accounts.
- [ ] Record the client ID fingerprint, approved scopes, verification outcome,
  artifact checksum, and clean-account smoke test with each release.

## Drive scope decision

The current provider lists arbitrary folders, reads/writes their children, and
polls Drive changes. It requests full `https://www.googleapis.com/auth/drive`,
which Google classifies as restricted. Google recommends `drive.file` plus
Google Picker for access to user-selected files. RocKIT's recursive arbitrary
folder workflow has not been demonstrated to work under that per-file grant,
especially for existing descendants and change polling. Keep the current scope
until a separate Picker prototype proves equivalent folder behavior; do not
silently reduce scope and lose existing data access. If restricted Drive data is
stored or transmitted by the hosted backend, plan for a security assessment.

References: [Google Web server OAuth](https://developers.google.com/identity/protocols/oauth2/web-server),
[OAuth policies](https://developers.google.com/identity/protocols/oauth2/policies),
[Drive scope classifications and Picker guidance](https://developers.google.com/workspace/drive/api/guides/api-specific-auth),
and [Google Picker overview](https://developers.google.com/workspace/drive/picker/guides/overview).
