// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')

const {
  CONNECTION_METADATA_KEY,
  GOOGLE_DRIVE_SCOPE,
  TOKEN_SECRET_KEY,
  GoogleDriveOAuthClient,
} = require('../src/google-drive-oauth-client')

function createContext({ metadata, tokens } = {}) {
  const globalValues = new Map()
  const secretValues = new Map()
  if (metadata) {
    globalValues.set(CONNECTION_METADATA_KEY, metadata)
  }
  if (tokens) {
    secretValues.set(TOKEN_SECRET_KEY, JSON.stringify(tokens))
  }
  return {
    globalState: {
      get: jest.fn((key) => globalValues.get(key)),
      update: jest.fn(async (key, value) => {
        if (value === undefined) {
          globalValues.delete(key)
        } else {
          globalValues.set(key, value)
        }
      }),
    },
    secrets: {
      get: jest.fn(async (key) => secretValues.get(key)),
      store: jest.fn(async (key, value) => secretValues.set(key, value)),
      delete: jest.fn(async (key) => secretValues.delete(key)),
    },
  }
}

function response(status, value) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(value),
  }
}

function createLoopbackServer() {
  const server = new EventEmitter()
  server.listen = (_port, _host, callback) => callback()
  server.address = () => ({ address: '127.0.0.1', family: 'IPv4', port: 43123 })
  server.close = jest.fn()
  server.request = (url, headers = {}) =>
    new Promise((resolve) => {
      const responseHeaders = new Map()
      const response = {
        setHeader: jest.fn((name, value) => responseHeaders.set(name, value)),
        end: (body) => resolve({ statusCode: response.statusCode, body, headers: responseHeaders }),
      }
      server.emit('request', { url, headers }, response)
    })
  return server
}

function createVscode(onOpen) {
  return {
    env: { openExternal: jest.fn(onOpen) },
    Uri: { parse: (value) => ({ toString: () => value }) },
  }
}

describe('Google Drive OAuth client', () => {
  test('derives the public start route from a configured callback path', () => {
    const client = new GoogleDriveOAuthClient(
      createVscode(async () => true), createContext(),
      { build: 'production', clientType: 'web', clientId: 'web-client' },
    )
    assert.equal(
      client.webStartPath('https://rockit.example.test/auth/drive/return'),
      '/auth/drive/start',
    )
  })

  test('uses the HTTPS Web callback, session cookie, PKCE, and server-only client secret', async () => {
    const context = createContext()
    const server = createLoopbackServer()
    const tokenFetch = jest.fn(async () => response(200, {
      access_token: 'web-access', refresh_token: 'web-refresh',
      expires_in: 3600, scope: GOOGLE_DRIVE_SCOPE,
    }))
    let callback
    const vscode = createVscode(async (uri) => {
      const start = await server.request(uri.toString())
      assert.equal(start.statusCode, 302)
      assert.match(start.headers.get('Set-Cookie'), /HttpOnly; Secure; SameSite=Lax/)
      const authorizationUrl = new URL(start.headers.get('Location'))
      assert.equal(
        authorizationUrl.searchParams.get('redirect_uri'),
        'https://rockit.example.test/oauth/google-drive/callback',
      )
      assert.equal(authorizationUrl.searchParams.get('code_challenge_method'), 'S256')
      const state = authorizationUrl.searchParams.get('state')
      const path = `/oauth/google-drive/callback?code=web-code&state=${state}`
      const rejected = await server.request(path)
      assert.equal(rejected.statusCode, 403)
      const cookie = start.headers.get('Set-Cookie').split(';')[0]
      const wrongState = await server.request(
        '/oauth/google-drive/callback?code=web-code&state=wrong-state',
        { cookie },
      )
      assert.equal(wrongState.statusCode, 400)
      assert.equal(tokenFetch.mock.calls.length, 0)
      callback = server.request(path, { cookie })
      return true
    })
    const client = new GoogleDriveOAuthClient(
      vscode, context,
      {
        build: 'production', clientType: 'web', clientId: 'web-client',
        clientSecret: 'server-only-secret',
        redirectUri: 'https://rockit.example.test/oauth/google-drive/callback',
        callbackPort: 43123, isolatedInstanceId: 'user-1',
      },
      { createServer: () => server, fetch: tokenFetch },
    )

    assert.equal((await client.connect()).state, 'connected')
    const result = await callback
    assert.equal(result.statusCode, 303)
    assert.equal(result.headers.get('Location'), 'https://rockit.example.test/')
    const body = tokenFetch.mock.calls[0][1].body
    assert.equal(body.get('client_secret'), 'server-only-secret')
    assert.equal(body.get('redirect_uri'), 'https://rockit.example.test/oauth/google-drive/callback')
    assert.ok(body.get('code_verifier'))
    assert.equal(vscode.env.openExternal.mock.calls[0][0].toString().includes('client_secret'), false)
  })

  test('authorizes with PKCE through the loopback callback and stores tokens as secrets', async () => {
    const context = createContext({
      metadata: { accountId: 'account-1', displayName: 'Test Account' },
    })
    const tokenFetch = jest.fn(async () =>
      response(200, {
        access_token: 'access-token',
        refresh_token: 'refresh-token',
        expires_in: 3600,
        scope: GOOGLE_DRIVE_SCOPE,
        token_type: 'Bearer',
      }),
    )
    let callback
    const loopbackServer = createLoopbackServer()
    const vscode = createVscode(async (uri) => {
      const authorizationUrl = new URL(uri.toString())
      const redirectUri = authorizationUrl.searchParams.get('redirect_uri')
      assert.equal(authorizationUrl.searchParams.get('client_id'), 'public-client')
      assert.equal(authorizationUrl.searchParams.get('scope'), GOOGLE_DRIVE_SCOPE)
      assert.equal(authorizationUrl.searchParams.get('code_challenge_method'), 'S256')
      assert.ok(authorizationUrl.searchParams.get('code_challenge'))
      assert.equal(authorizationUrl.searchParams.get('prompt'), 'consent select_account')
      callback = loopbackServer.request(
        `${redirectUri}?code=authorization-code&state=${authorizationUrl.searchParams.get('state')}`,
      )
      return true
    })
    const client = new GoogleDriveOAuthClient(
      vscode,
      context,
      { build: 'development', clientId: 'public-client' },
      {
        fetch: tokenFetch,
        now: () => 1_794_412_800_000,
        createServer: () => loopbackServer,
      },
    )

    const status = await client.connect(true)
    await callback

    assert.deepEqual(status, {
      state: 'connected',
      account: { id: 'account-1', displayName: 'Test Account' },
      checkedAt: 1_794_412_800_000,
    })
    assert.equal(tokenFetch.mock.calls.length, 1)
    const tokenRequest = tokenFetch.mock.calls[0][1].body
    assert.equal(tokenRequest.get('client_id'), 'public-client')
    assert.equal(tokenRequest.get('code'), 'authorization-code')
    assert.ok(tokenRequest.get('code_verifier'))
    assert.equal(tokenRequest.get('grant_type'), 'authorization_code')
    assert.match(
      tokenRequest.get('redirect_uri'),
      /^http:\/\/127\.0\.0\.1:\d+\/oauth\/google-drive$/,
    )
    assert.equal(tokenRequest.get('client_secret'), null)

    const stored = JSON.parse(
      context.secrets.store.mock.calls.find(([key]) => key === TOKEN_SECRET_KEY)[1],
    )
    assert.equal(stored.access_token, 'access-token')
    assert.equal(stored.refresh_token, 'refresh-token')
    assert.equal(stored.clientId, 'public-client')
    assert.equal(stored.obtainedAt, 1_794_412_800_000)
    const metadataUpdate = context.globalState.update.mock.calls.at(-1)
    assert.equal(metadataUpdate[0], CONNECTION_METADATA_KEY)
    assert.equal(metadataUpdate[1].accountId, 'account-1')
    assert.equal(metadataUpdate[1].displayName, 'Test Account')
    assert.equal(metadataUpdate[1].lastConnectedAt, 1_794_412_800_000)
  })

  test('rejects a callback whose state does not match', async () => {
    const context = createContext()
    let callback
    const loopbackServer = createLoopbackServer()
    const vscode = createVscode(async (uri) => {
      const authorizationUrl = new URL(uri.toString())
      callback = loopbackServer.request(
        `${authorizationUrl.searchParams.get('redirect_uri')}?code=code&state=wrong-state`,
      )
      return true
    })
    const client = new GoogleDriveOAuthClient(
      vscode,
      context,
      { build: 'development', clientId: 'public-client' },
      { createServer: () => loopbackServer },
    )

    await assert.rejects(client.connect(), {
      code: 'authorization-denied',
      message: 'Google Drive authorization state did not match.',
    })
    await callback
    assert.equal(context.secrets.store.mock.calls.length, 0)
  })

  test('refreshes expired tokens without a client secret', async () => {
    const context = createContext({
      tokens: {
        access_token: 'expired-token',
        refresh_token: 'refresh-token',
        expires_in: 3600,
        scope: GOOGLE_DRIVE_SCOPE,
        clientId: 'development-client',
        obtainedAt: 1_000,
      },
    })
    const tokenFetch = jest.fn(async () =>
      response(200, {
        access_token: 'refreshed-token',
        expires_in: 3600,
        token_type: 'Bearer',
      }),
    )
    const client = new GoogleDriveOAuthClient(
      createVscode(async () => true),
      context,
      { build: 'production', clientId: 'development-client' },
      { fetch: tokenFetch, now: () => 4_000_000 },
    )

    assert.deepEqual(await client.getConnectionStatus(), {
      state: 'connected',
      checkedAt: 4_000_000,
    })
    const body = tokenFetch.mock.calls[0][1].body
    assert.equal(body.get('client_id'), 'development-client')
    assert.equal(body.get('refresh_token'), 'refresh-token')
    assert.equal(body.get('grant_type'), 'refresh_token')
    assert.equal(body.get('client_secret'), null)
    const stored = JSON.parse(context.secrets.store.mock.calls.at(-1)[1])
    assert.equal(stored.access_token, 'refreshed-token')
    assert.equal(stored.refresh_token, 'refresh-token')
    assert.equal(stored.scope, GOOGLE_DRIVE_SCOPE)
  })

  test('does not reuse tokens issued to a different OAuth client', async () => {
    const context = createContext({
      tokens: {
        access_token: 'old-token', refresh_token: 'old-refresh',
        expires_in: 3600, scope: GOOGLE_DRIVE_SCOPE,
        clientId: 'desktop-client', obtainedAt: 1,
      },
    })
    const client = new GoogleDriveOAuthClient(
      createVscode(async () => true), context,
      { build: 'production', clientId: 'web-client' },
    )
    assert.equal((await client.getConnectionStatus()).state, 'disconnected')
  })

  test('sends a configured runtime client secret only to the token endpoint', async () => {
    const context = createContext()
    const tokenFetch = jest
      .fn()
      .mockResolvedValueOnce(
        response(200, {
          access_token: 'access-token',
          refresh_token: 'refresh-token',
          expires_in: 3600,
          scope: GOOGLE_DRIVE_SCOPE,
        }),
      )
      .mockResolvedValueOnce(
        response(200, {
          access_token: 'refreshed-token',
          expires_in: 3600,
        }),
      )
    const client = new GoogleDriveOAuthClient(
      createVscode(async () => true),
      context,
      {
        build: 'development',
        clientId: 'confidential-client',
        clientSecret: 'runtime-secret',
      },
      { fetch: tokenFetch, now: () => 4_000_000 },
    )

    await client.exchangeCode(
      'authorization-code',
      'code-verifier',
      'http://127.0.0.1:43123/oauth/google-drive',
    )
    await client.refreshTokens({
      access_token: 'expired-token',
      refresh_token: 'refresh-token',
      expires_in: 1,
      scope: GOOGLE_DRIVE_SCOPE,
      clientId: 'confidential-client',
      obtainedAt: 1,
    })

    assert.equal(tokenFetch.mock.calls[0][1].body.get('client_secret'), 'runtime-secret')
    assert.equal(tokenFetch.mock.calls[1][1].body.get('client_secret'), 'runtime-secret')
    const stored = JSON.parse(context.secrets.store.mock.calls.at(-1)[1])
    assert.equal(stored.clientSecret, undefined)
    assert.equal(stored.client_secret, undefined)
  })

  test('reports revoked refresh tokens as expired and disconnect clears persisted state', async () => {
    const context = createContext({
      metadata: { accountId: 'account-1' },
      tokens: {
        access_token: 'expired-token',
        refresh_token: 'revoked-token',
        expires_in: 1,
        scope: GOOGLE_DRIVE_SCOPE,
        clientId: 'public-client',
        obtainedAt: 1,
      },
    })
    const client = new GoogleDriveOAuthClient(
      createVscode(async () => true),
      context,
      { build: 'development', clientId: 'public-client' },
      {
        fetch: async () =>
          response(400, {
            error: 'invalid_grant',
            error_description: 'Token has been revoked.',
          }),
        now: () => 10_000,
      },
    )

    assert.deepEqual(await client.getConnectionStatus(), {
      state: 'expired',
      account: { id: 'account-1' },
      checkedAt: 10_000,
    })
    assert.deepEqual(await client.disconnect(), {
      state: 'disconnected',
      checkedAt: 10_000,
    })
    assert.equal(context.secrets.delete.mock.calls.at(-1)[0], TOKEN_SECRET_KEY)
    assert.equal(context.globalState.update.mock.calls.at(-1)[0], CONNECTION_METADATA_KEY)
    assert.equal(context.globalState.update.mock.calls.at(-1)[1], undefined)
  })
})
