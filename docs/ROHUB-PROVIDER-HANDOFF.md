# ROHub provider implementation handoff

Updated: 2026-11-04

## Working context

- Branch: `27733-ROHub-plugin-implementation`
- Ticket: `#27733`
- Latest commit before this work: `da48c5e0 refs #27733 - add ROHub repository provider with Keycloak authentication`
- Recommended commit message for the complete current uncommitted change set:

  ```text
  refs #27733 - support linking local RO-Crates to ROHub Research Objects
  ```

## Current state

The basic ROHub repository provider is implemented and bundled with RocKIT. It currently supports:

- registering `ROHub` as a repository type;
- provider-managed authentication through the generic RocKIT authentication contract;
- a native RocKIT username/password credentials dialog;
- Keycloak password-grant login using ROHub's official public CLI client;
- secure access-token and refresh-token persistence through VS Code secret storage;
- lazy access-token refresh, including a 30-second pre-expiry safety window;
- retention of the refresh session after temporary network failures;
- removal of an invalid or expired refresh session after Keycloak rejects it;
- explicit reconnect and sign-out actions;
- authenticated connection validation through `users/whoami/`;
- linking a local RO-Crate to an existing ROHub Research Object;
- UUID parsing from direct identifiers, `rohub:` identifiers, API URLs, portal URLs,
  `roedit?ro=<UUID>` editing URLs, and `w3id.org/ro-id` URLs;
- authenticated Research Object and RO-Crate metadata retrieval;
- normalization of the standard `www.rohub.org` portal URL to the official
  `api.rohub.org/api/` host, including rejection of accidental HTML validation responses;
- title mismatch preview and conservative file-entity mapping;
- `.rockit` entity-mapping and export-log persistence for linked objects;
- linked Research Object discovery through the provider `listTargets` operation;
- configurable Keycloak token URL and client ID;
- dark-mode authentication status and action styling.

The UI deliberately shows only:

```text
RocKIT refreshes the access token automatically.
```

Exact access-token and refresh-session expiration dates are recorded internally but are not displayed.

## ROHub authentication defaults

These defaults were verified against the official ROHub Python client and live OpenID discovery:

- API: `https://api.rohub.org/api/`
- Keycloak token endpoint: `https://login.rohub.org/auth/realms/rohub/protocol/openid-connect/token`
- Public client ID: `rohub2020-public-cli`
- Grant used by this first implementation: `password`
- Refresh grant: `refresh_token`
- Connection validation endpoint: `users/whoami/`

The user's password is sent only to the Keycloak token endpoint and is never stored. Browser-based EGI Check-in is not implemented; it would require an authorization-code/PKCE client and a redirect URI registered by ROHub.

## Token lifecycle behavior

Refresh is lazy rather than timer-based. RocKIT does not need to remain running.

1. Keycloak returns `expires_in` and `refresh_expires_in` during login.
2. RocKIT stores the tokens and calculated timestamps in extension secret storage.
3. The next authenticated operation checks the access token.
4. If it expires within 30 seconds, RocKIT uses the refresh token first.
5. If RocKIT was closed, the same check happens after restart on the next authenticated operation.
6. If the refresh session expired or Keycloak rejects it with `400`/`401`, the local session is removed and the user must reconnect.
7. If refresh fails because of a temporary transport problem, tokens are retained so the operation can be retried later.

Only connection validation currently consumes `authentication.accessToken(...)`. Every future ROHub operation must use the same method before making an authenticated request so it receives this refresh behavior.

## Important files

### RocKIT integration

- `theia-extensions/data-repository-manager/src/browser/repository-provider-registry.ts`
  - credential prompt descriptors and `rockit.repositories.promptCredentials`;
  - authentication result fields.
- `theia-extensions/data-repository-manager/src/browser/data-repository-manager-contribution.ts`
  - opens the native credential dialog for repository plugins.
- `theia-extensions/data-repository-manager/src/browser/components/repository-credentials-dialog.tsx`
  - native credentials modal.
- `theia-extensions/data-repository-manager/src/browser/components/data-repository-config-dialog.tsx`
  - sign-in, reconnect, sign-out, status, and refresh note.
- `theia-extensions/data-repository-manager/src/browser/styles/data-repository-config-dialog.css`
  - blue reconnect button, strong red sign-out button, and authentication layout.

### ROHub provider

- `repository-plugins/rohub-repository-provider/src/rohub-authentication.js`
  - credentials prompt, token exchange, secure storage, refresh, and disconnect.
- `repository-plugins/rohub-repository-provider/src/rohub-client.js`
  - API base URL normalization, `users/whoami/`, Research Object lookup, and
    RO-Crate metadata download requests.
- `repository-plugins/rohub-repository-provider/src/rohub-link-operation.js`
  - Research Object identifier parsing, link preview, conservative entity mapping,
    and local link-state persistence.
- `repository-plugins/rohub-repository-provider/src/rohub-provider.js`
  - command registration and RocKIT provider descriptor.
- `repository-plugins/rohub-repository-provider/README.md`
  - current supported scope and authentication limitations.
- `package.json`
  - bundles and tests the ROHub provider.

## Verification completed

- `yarn workspace data-repository-manager build` passes.
- Full Data Repository Manager suite passed: 91 tests.
- Existing repository-provider suites passed:
  - ARP: 59 tests;
  - Dataverse: 32 tests;
  - Zenodo: 41 tests.
- ROHub provider suite passes: 16 tests across authentication, client, provider,
  and link behavior.
- ROHub VSIX packaging passed.
- Live OpenID discovery returned the expected token endpoint.
- The unauthenticated `users/whoami/` request correctly returned `401`.
- Manual UI testing confirmed login, reconnect, sign-out, secure session persistence, and current styling.

Windows sandboxed Jest runs sometimes fail while renaming cache files under the sandbox temp directory with `EPERM`. Rerunning the same tests outside that sandbox succeeds; this is not a test failure in the implementation.

## Current limitations

- The provider advertises authentication, authentication status, disconnect,
  validation, link, and linked-target listing operations.
- There are no ROHub `import`, `create`, `update`, `sync`, `delete`, or `link` operations yet.
- Browser/EGI SSO is not implemented.
- No background refresh timer exists by design; refresh happens immediately before the next authenticated operation.
- `RohubAuthenticationError extends Error` is valid JavaScript. An IDE may incorrectly underline the built-in global `Error` when its JavaScript standard library is not configured.

## Recommended next task

Implement the first real repository operation. A useful order is:

1. Add RO-Crate ZIP download/import through `ros/{identifier}/crate/download/`
   using `Accept: application/zip`.
2. Add Research Object creation and RO-Crate upload/export.
3. Add update/synchronization and delete behavior.
4. Add lifecycle-specific functionality such as snapshots, archives, and DOI publication later.

Before each authenticated API request, obtain the token through:

```js
const accessToken = await authentication.accessToken(input)
```

Do not read stored tokens directly in operation classes, and do not persist user passwords.

## Suggested first command tomorrow

```powershell
git status --short --ignore-submodules=all
```

Then read this handoff and inspect the ROHub API methods for RO-Crate download and Research Object creation before implementing the first operation.
