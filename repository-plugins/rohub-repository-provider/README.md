# RocKIT ROHub repository provider

This extension registers ROHub as a repository provider in RocKIT. The initial
implementation covers connection authentication and validation.

Authentication follows the public CLI flow documented and implemented by the
official ROHub Python client:

- a RocKIT-native credentials dialog;
- Keycloak password grant using the `rohub2020-public-cli` public client;
- access and refresh tokens stored in VS Code secret storage;
- automatic access-token refresh;
- authenticated validation through `users/whoami/`;
- explicit sign-out and secret removal.

The user's password is submitted directly to the configured Keycloak token
endpoint and is never persisted by RocKIT. Browser-based EGI Check-in requires
an authorization-code/PKCE client and redirect URI registered by ROHub, so it is
outside this first authentication implementation.

The default API base URL is `https://api.rohub.org/api/`. RocKIT also accepts
`https://api.rohub.org` and adds the `/api/` path automatically.

Run the focused tests with `yarn test` in this directory.
