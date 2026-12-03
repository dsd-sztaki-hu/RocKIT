// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { createHash, randomBytes, timingSafeEqual } = require('node:crypto')
const { createServer } = require('node:http')

const GOOGLE_AUTHORIZATION_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
const GOOGLE_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive'
const CALLBACK_PATH = '/oauth/google-drive'
const AUTHORIZATION_TIMEOUT_MS = 5 * 60 * 1000
const TOKEN_SECRET_KEY = 'rockit.googleDrive.oauthTokens'
const CONNECTION_METADATA_KEY = 'rockit.googleDrive.connectionMetadata'

class GoogleDriveOAuthError extends Error {
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'GoogleDriveOAuthError'
    this.code = code
    this.retryable = options.retryable
  }
}

class GoogleDriveOAuthClient {
  /**
   * @param {typeof import('vscode')} vscode
   * @param {import('vscode').ExtensionContext} context
   * @param {{ build: string, clientId: string }} config
   * @param {object} options
   */
  constructor(vscode, context, config, options = {}) {
    this.vscode = vscode
    this.context = context
    this.config = config
    this.fetch = options.fetch ?? globalThis.fetch
    this.createServer = options.createServer ?? createServer
    this.randomBytes = options.randomBytes ?? randomBytes
    this.createHash = options.createHash ?? createHash
    this.now = options.now ?? Date.now
    this.setTimeout = options.setTimeout ?? globalThis.setTimeout
    this.clearTimeout = options.clearTimeout ?? globalThis.clearTimeout
    this.authorizationTimeoutMs =
      options.authorizationTimeoutMs ?? AUTHORIZATION_TIMEOUT_MS
    this.activeAuthorization = undefined
  }

  async connect(forceAccountSelection = false) {
    if (!forceAccountSelection) {
      const status = await this.getConnectionStatus()
      if (status.state === 'connected') {
        return status
      }
    }
    if (this.activeAuthorization) {
      throw new GoogleDriveOAuthError(
        'temporarily-unavailable',
        'Google Drive authorization is already in progress.',
        { retryable: true },
      )
    }

    const state = this.randomBase64Url(32)
    const codeVerifier = this.randomBase64Url(64)
    const codeChallenge = this.base64Url(
      this.createHash('sha256').update(codeVerifier).digest(),
    )
    const web = this.config.clientType === 'web'
    const startToken = web ? this.randomBase64Url(32) : undefined
    const sessionCookie = web ? this.randomBase64Url(32) : undefined
    const server = this.createServer()
    const redirectUri = await this.listen(server)

    return new Promise((resolve, reject) => {
      const finish = (error, status) => {
        const active = this.activeAuthorization
        if (!active || active.server !== server) {
          return
        }
        this.activeAuthorization = undefined
        this.clearTimeout(active.timeout)
        server.close()
        if (error) {
          reject(error)
        } else {
          resolve(status)
        }
      }
      const timeout = this.setTimeout(
        () =>
          finish(
            new GoogleDriveOAuthError(
              'cancelled',
              'Google Drive authorization timed out.',
            ),
          ),
        this.authorizationTimeoutMs,
      )
      this.activeAuthorization = { server, timeout, reject: finish }
      const authorizationUrl = this.authorizationUrl({
        state,
        codeChallenge,
        redirectUri,
        forceAccountSelection,
      })
      const authorization = {
        state,
        codeVerifier,
        redirectUri,
        startToken,
        sessionCookie,
        authorizationUrl,
      }
      server.on('request', (request, response) => {
        void this.handleCallback(request, response, authorization, finish)
      })
      const browserUrl = web
        ? new URL(`${this.webStartPath(redirectUri)}/${startToken}`, redirectUri).toString()
        : authorizationUrl
      Promise.resolve(
        this.vscode.env.openExternal(this.vscode.Uri.parse(browserUrl)),
      )
        .then((opened) => {
          if (!opened) {
            finish(
              new GoogleDriveOAuthError(
                'temporarily-unavailable',
                'The system browser could not be opened for Google Drive authorization.',
                { retryable: true },
              ),
            )
          }
        })
        .catch((error) =>
          finish(
            new GoogleDriveOAuthError(
              'temporarily-unavailable',
              error instanceof Error ? error.message : String(error),
              { retryable: true },
            ),
          ),
        )
    })
  }

  async disconnect() {
    this.cancelActiveAuthorization('Google Drive authorization was cancelled.')
    await this.context.secrets.delete(TOKEN_SECRET_KEY)
    await this.context.globalState.update(CONNECTION_METADATA_KEY, undefined)
    return this.status('disconnected')
  }

  async getConnectionStatus() {
    const tokens = await this.readTokens()
    if (!tokens) {
      return this.status('disconnected')
    }
    if (!this.hasDriveScope(tokens.scope)) {
      return this.status('expired')
    }
    if (this.tokenIsCurrent(tokens)) {
      return this.status('connected')
    }
    if (!tokens.refresh_token) {
      return this.status('expired')
    }
    try {
      await this.refreshTokens(tokens)
      return this.status('connected')
    } catch (error) {
      if (
        error instanceof GoogleDriveOAuthError &&
        error.code === 'authentication-expired'
      ) {
        return this.status('expired')
      }
      return this.status('error', this.toProviderError(error))
    }
  }

  async getAccessToken() {
    const tokens = await this.readTokens()
    if (!tokens) {
      throw new GoogleDriveOAuthError(
        'authentication-required',
        'Connect Google Drive to continue.',
      )
    }
    if (!this.hasDriveScope(tokens.scope)) {
      throw new GoogleDriveOAuthError(
        'authentication-expired',
        'Reconnect Google Drive and approve full Drive access.',
      )
    }
    if (this.tokenIsCurrent(tokens)) {
      return tokens.access_token
    }
    if (!tokens.refresh_token) {
      throw new GoogleDriveOAuthError(
        'authentication-expired',
        'Google Drive authorization expired. Connect again to continue.',
      )
    }
    return (await this.refreshTokens(tokens)).access_token
  }

  dispose() {
    this.cancelActiveAuthorization('Google Drive authorization was cancelled.')
  }

  authorizationUrl({ state, codeChallenge, redirectUri, forceAccountSelection }) {
    const url = new URL(GOOGLE_AUTHORIZATION_URL)
    url.searchParams.set('client_id', this.config.clientId)
    url.searchParams.set('redirect_uri', redirectUri)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('scope', GOOGLE_DRIVE_SCOPE)
    url.searchParams.set('access_type', 'offline')
    url.searchParams.set(
      'prompt',
      forceAccountSelection ? 'consent select_account' : 'consent',
    )
    url.searchParams.set('state', state)
    url.searchParams.set('code_challenge', codeChallenge)
    url.searchParams.set('code_challenge_method', 'S256')
    return url.toString()
  }

  async handleCallback(request, response, authorization, finish) {
    const web = this.config.clientType === 'web'
    const requestUrl = new URL(request.url ?? '/', web ? authorization.redirectUri : 'http://127.0.0.1')
    const callbackPath = web ? new URL(authorization.redirectUri).pathname : CALLBACK_PATH
    if (web && requestUrl.pathname === `${this.webStartPath(authorization.redirectUri)}/${authorization.startToken}`) {
      response.statusCode = 302
      response.setHeader('Location', authorization.authorizationUrl)
      response.setHeader('Set-Cookie', `rockit_drive_oauth=${authorization.sessionCookie}; HttpOnly; Secure; SameSite=Lax; Path=${callbackPath}; Max-Age=300`)
      response.setHeader('Cache-Control', 'no-store')
      response.setHeader('Referrer-Policy', 'no-referrer')
      response.end()
      return
    }
    if (requestUrl.pathname !== callbackPath) {
      this.respond(response, 404, 'Not found')
      return
    }
    if (web) {
      const cookie = (request.headers?.cookie ?? '').split(';')
        .map((part) => part.trim())
        .find((part) => part.startsWith('rockit_drive_oauth='))
        ?.slice('rockit_drive_oauth='.length)
      if (!this.safeEqual(cookie, authorization.sessionCookie)) {
        this.respond(response, 403, 'Google Drive authorization session did not match.')
        return
      }
    }
    if (!this.safeEqual(requestUrl.searchParams.get('state'), authorization.state)) {
      const error = new GoogleDriveOAuthError(
        'authorization-denied',
        'Google Drive authorization state did not match.',
      )
      this.respond(response, 400, error.message)
      if (!web) finish(error)
      return
    }
    if (web) {
      response.setHeader('Set-Cookie', `rockit_drive_oauth=; HttpOnly; Secure; SameSite=Lax; Path=${callbackPath}; Max-Age=0`)
    }
    const oauthError = requestUrl.searchParams.get('error')
    if (oauthError) {
      const error = new GoogleDriveOAuthError(
        oauthError === 'access_denied'
          ? 'authorization-denied'
          : 'authentication-required',
        `Google Drive authorization failed: ${oauthError}`,
      )
      this.respond(response, 400, error.message)
      finish(error)
      return
    }
    const code = requestUrl.searchParams.get('code')
    if (!code) {
      const error = new GoogleDriveOAuthError(
        'invalid-request',
        'Google Drive did not return an authorization code.',
      )
      this.respond(response, 400, error.message)
      finish(error)
      return
    }

    if (authorization.processing) {
      this.respond(response, 409, 'Google Drive authorization is already being completed.')
      return
    }
    authorization.processing = true

    try {
      const tokens = await this.exchangeCode(
        code,
        authorization.codeVerifier,
        authorization.redirectUri,
      )
      await this.storeTokens(tokens)
      await this.rememberConnectedAt()
      const status = this.status('connected')
      if (web) {
        response.statusCode = 303
        response.setHeader('Location', new URL('/', authorization.redirectUri).toString())
        response.setHeader('Cache-Control', 'no-store')
        response.setHeader('Referrer-Policy', 'no-referrer')
        response.end()
      } else {
        this.respond(
          response,
          200,
          'Google Drive is connected. You can close this window and return to RocKIT.',
        )
      }
      finish(undefined, status)
    } catch (error) {
      const normalized = this.normalizeError(error)
      this.respond(response, 500, normalized.message)
      finish(normalized)
    }
  }

  async exchangeCode(code, codeVerifier, redirectUri) {
    const body = new URLSearchParams({
      client_id: this.config.clientId,
      code,
      code_verifier: codeVerifier,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
    })
    if (this.config.clientSecret) {
      body.set('client_secret', this.config.clientSecret)
    }
    const response = await this.fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    })
    return this.tokenResponse(response, 'Google authorization-code exchange failed.')
  }

  async refreshTokens(tokens) {
    const body = new URLSearchParams({
      client_id: tokens.clientId,
      refresh_token: tokens.refresh_token,
      grant_type: 'refresh_token',
    })
    if (this.config.clientSecret) {
      body.set('client_secret', this.config.clientSecret)
    }
    const response = await this.fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    })
    const refreshed = await this.tokenResponse(
      response,
      'Google access-token refresh failed.',
    )
    const next = {
      ...tokens,
      ...refreshed,
      refresh_token: refreshed.refresh_token || tokens.refresh_token,
      scope: refreshed.scope || tokens.scope,
      obtainedAt: this.now(),
    }
    await this.context.secrets.store(TOKEN_SECRET_KEY, JSON.stringify(next))
    return next
  }

  async tokenResponse(response, message) {
    const responseBody = await response.text()
    let value
    try {
      value = JSON.parse(responseBody)
    } catch {
      value = undefined
    }
    if (!response.ok) {
      const detail = [value?.error, value?.error_description]
        .filter((item) => typeof item === 'string' && item)
        .join(': ')
      throw new GoogleDriveOAuthError(
        value?.error === 'invalid_grant'
          ? 'authentication-expired'
          : 'temporarily-unavailable',
        `${message} HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
        { retryable: value?.error !== 'invalid_grant' },
      )
    }
    if (
      typeof value?.access_token !== 'string' ||
      typeof value?.expires_in !== 'number'
    ) {
      throw new GoogleDriveOAuthError(
        'internal',
        `${message} The token response was incomplete.`,
      )
    }
    return value
  }

  async storeTokens(tokens) {
    const previous = await this.readTokens()
    const stored = {
      ...tokens,
      refresh_token:
        tokens.refresh_token ||
        (previous?.clientId === this.config.clientId
          ? previous.refresh_token
          : undefined),
      scope: tokens.scope || GOOGLE_DRIVE_SCOPE,
      clientId: this.config.clientId,
      obtainedAt: this.now(),
    }
    await this.context.secrets.store(TOKEN_SECRET_KEY, JSON.stringify(stored))
  }

  async readTokens() {
    const serialized = await this.context.secrets.get(TOKEN_SECRET_KEY)
    if (!serialized) {
      return undefined
    }
    try {
      const tokens = JSON.parse(serialized)
      if (
        typeof tokens.access_token !== 'string' ||
        typeof tokens.expires_in !== 'number' ||
        typeof tokens.clientId !== 'string' ||
        typeof tokens.obtainedAt !== 'number'
      ) {
        return undefined
      }
      if (tokens.clientId !== this.config.clientId) return undefined
      return tokens
    } catch {
      return undefined
    }
  }

  async rememberConnectedAt() {
    const previous = this.context.globalState.get(CONNECTION_METADATA_KEY)
    if (!previous || typeof previous !== 'object' || Array.isArray(previous)) {
      return
    }
    await this.context.globalState.update(CONNECTION_METADATA_KEY, {
      ...previous,
      lastConnectedAt: this.now(),
    })
  }

  status(state, error) {
    const metadata = this.context.globalState.get(CONNECTION_METADATA_KEY)
    const accountId =
      metadata && typeof metadata === 'object' && !Array.isArray(metadata)
        ? this.nonEmptyString(metadata.accountId)
        : undefined
    const displayName = accountId ? this.nonEmptyString(metadata.displayName) : undefined
    return {
      state,
      ...(accountId
        ? { account: { id: accountId, ...(displayName ? { displayName } : {}) } }
        : {}),
      ...(error ? { error } : {}),
      checkedAt: this.now(),
    }
  }

  toProviderError(error) {
    const normalized = this.normalizeError(error)
    return {
      type: 'remote-storage-provider-error',
      code: normalized.code,
      message: normalized.message,
      providerId: 'google-drive',
      retryable: normalized.retryable,
    }
  }

  normalizeError(error) {
    if (error instanceof GoogleDriveOAuthError) {
      return error
    }
    return new GoogleDriveOAuthError(
      'temporarily-unavailable',
      error instanceof Error ? error.message : String(error),
      { retryable: true },
    )
  }

  tokenIsCurrent(tokens) {
    return this.now() < tokens.obtainedAt + tokens.expires_in * 1000 - 60_000
  }

  hasDriveScope(scope) {
    return (scope ?? '')
      .split(/\s+/)
      .some(
        (value) => value === 'drive' || value === 'https://www.googleapis.com/auth/drive',
      )
  }

  async listen(server) {
    return new Promise((resolve, reject) => {
      const onError = (error) => reject(error)
      server.once('error', onError)
      const web = this.config.clientType === 'web'
      server.listen(web ? this.config.callbackPort : 0, '127.0.0.1', () => {
        server.off('error', onError)
        const address = server.address()
        if (!address || typeof address === 'string') {
          server.close()
          reject(new Error('Google Drive OAuth callback server did not expose a port.'))
          return
        }
        resolve(web
          ? this.config.redirectUri
          : `http://127.0.0.1:${address.port}${CALLBACK_PATH}`)
      })
    })
  }

  cancelActiveAuthorization(message) {
    const active = this.activeAuthorization
    if (!active) {
      return
    }
    active.reject(new GoogleDriveOAuthError('cancelled', message))
  }

  respond(response, statusCode, body) {
    response.statusCode = statusCode
    response.setHeader('Content-Type', 'text/plain; charset=utf-8')
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.end(body)
  }

  safeEqual(left, right) {
    if (typeof left !== 'string' || typeof right !== 'string') return false
    const a = Buffer.from(left)
    const b = Buffer.from(right)
    return a.length === b.length && timingSafeEqual(a, b)
  }

  webStartPath(redirectUri) {
    const callbackPath = new URL(redirectUri).pathname
    const parent = callbackPath.slice(0, callbackPath.lastIndexOf('/'))
    return `${parent}/start`
  }

  randomBase64Url(size) {
    return this.base64Url(this.randomBytes(size))
  }

  base64Url(value) {
    return Buffer.from(value)
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '')
  }

  nonEmptyString(value) {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined
  }
}

module.exports = {
  AUTHORIZATION_TIMEOUT_MS,
  CALLBACK_PATH,
  CONNECTION_METADATA_KEY,
  GOOGLE_DRIVE_SCOPE,
  GOOGLE_TOKEN_URL,
  TOKEN_SECRET_KEY,
  GoogleDriveOAuthClient,
  GoogleDriveOAuthError,
}
