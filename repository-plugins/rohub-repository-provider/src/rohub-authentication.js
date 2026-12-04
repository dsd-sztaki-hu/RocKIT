// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const DEFAULT_TOKEN_URL =
  'https://login.rohub.org/auth/realms/rohub/protocol/openid-connect/token'
const DEFAULT_CLIENT_ID = 'rohub2020-public-cli'
const EXPIRATION_SKEW_MS = 30_000
const PROMPT_CREDENTIALS_COMMAND = 'rockit.repositories.promptCredentials'

class RohubAuthenticationError extends Error {
  constructor(message, status) {
    super(message)
    this.name = 'RohubAuthenticationError'
    this.status = status
  }
}

class RohubAuthenticationService {
  constructor({
    vscode,
    context,
    fetchImpl = globalThis.fetch,
    now = () => Date.now(),
    tokenUrl,
    clientId,
  }) {
    if (typeof fetchImpl !== 'function')
      throw new Error('A fetch implementation is required.')
    if (!context?.secrets) throw new Error('VS Code secret storage is required.')
    this.vscode = vscode
    this.secrets = context.secrets
    this.fetchImpl = fetchImpl
    this.now = now
    this.sessionChecks = new Map()
    const configuration = vscode.workspace.getConfiguration('rockit.rohub')
    this.tokenUrl = tokenUrl || configuration.get('keycloakTokenUrl', DEFAULT_TOKEN_URL)
    this.clientId = clientId || configuration.get('keycloakClientId', DEFAULT_CLIENT_ID)
  }

  async authenticate(input) {
    const repository = requireRepository(input)
    const credentials = await this.vscode.commands.executeCommand(
      PROMPT_CREDENTIALS_COMMAND,
      {
        kind: 'credentials',
        title: { key: 'rockit/dataRepository/signInToRohub', defaultValue: 'Sign in to ROHub' },
        description: {
          key: 'rockit/dataRepository/rohubCredentialsDescription',
          defaultValue: 'Enter the credentials for your ROHub account. Your password is used only for this sign-in request and is not stored by RocKIT.',
        },
        acceptLabel: { key: 'rockit/dataRepository/signIn', defaultValue: 'Sign in' },
        fields: [
          {
            id: 'username',
            label: { key: 'rockit/dataRepository/emailOrUsername', defaultValue: 'Email or username' },
            type: 'text',
            required: true,
          },
          {
            id: 'password',
            label: { key: 'rockit/dataRepository/password', defaultValue: 'Password' },
            type: 'password',
            required: true,
          },
        ],
      },
    )
    if (!credentials) throw new Error('ROHub sign-in was cancelled.')
    const username = credentials.username
    const password = credentials.password
    if (typeof username !== 'string' || !username.trim()) {
      throw new Error('An ROHub email or username is required.')
    }
    if (typeof password !== 'string' || !password) {
      throw new Error('An ROHub password is required.')
    }

    const token = await this.exchangeToken({
      grant_type: 'password',
      client_id: this.clientId,
      username: username.trim(),
      password,
    })
    const session = this.createSession(token, { username: username.trim() })
    await this.writeSession(repository.id, session)
    return authenticationResult(session)
  }

  async status(input) {
    const repository = requireRepository(input)
    const usable = await this.ensureFreshSession(repository.id)
    return usable ? authenticationResult(usable) : { authenticated: false }
  }

  async accessToken(input) {
    const repository = requireRepository(input)
    const usable = await this.ensureFreshSession(repository.id)
    if (!usable?.accessToken) {
      throw new Error('Sign in to ROHub before validating this repository connection.')
    }
    return usable.accessToken
  }

  async disconnect(input) {
    const repository = requireRepository(input)
    // Finish an in-flight refresh before deleting it so it cannot restore a signed-out session.
    await this.sessionChecks.get(repository.id)?.catch(() => undefined)
    await this.secrets.delete(secretKey(repository.id))
    return { authenticated: false }
  }

  async ensureFreshSession(repositoryId) {
    const pending = this.sessionChecks.get(repositoryId)
    if (pending) return pending
    const check = this.refreshSession(repositoryId)
    this.sessionChecks.set(repositoryId, check)
    try {
      return await check
    } finally {
      if (this.sessionChecks.get(repositoryId) === check) this.sessionChecks.delete(repositoryId)
    }
  }

  async refreshSession(repositoryId) {
    const session = await this.readSession(repositoryId)
    if (!session) return undefined
    if (
      session.accessToken &&
      session.accessExpiresAt > this.now() + EXPIRATION_SKEW_MS
    ) {
      return session
    }
    if (!session.refreshToken || session.refreshExpiresAt <= this.now()) {
      await this.secrets.delete(secretKey(repositoryId))
      return undefined
    }
    try {
      const token = await this.exchangeToken({
        grant_type: 'refresh_token',
        client_id: this.clientId,
        refresh_token: session.refreshToken,
      })
      const refreshed = this.createSession(token, session)
      await this.writeSession(repositoryId, refreshed)
      return refreshed
    } catch (error) {
      if (error instanceof RohubAuthenticationError && [400, 401].includes(error.status)) {
        await this.secrets.delete(secretKey(repositoryId))
        return undefined
      }
      throw error
    }
  }

  async exchangeToken(values) {
    const response = await this.fetchImpl(this.tokenUrl, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(values).toString(),
    })
    const payload = await readPayload(response)
    if (!response.ok || !payload?.access_token) {
      const detail =
        payload?.error_description || payload?.error || `HTTP ${response.status}`
      throw new RohubAuthenticationError(`ROHub authentication failed: ${detail}`, response.status)
    }
    return payload
  }

  createSession(token, previous = {}) {
    const claims = decodeJwtPayload(token.access_token)
    const now = this.now()
    return {
      accessToken: token.access_token,
      refreshToken: token.refresh_token || previous.refreshToken,
      tokenType: token.token_type || previous.tokenType || 'Bearer',
      accessExpiresAt: now + secondsToMilliseconds(token.expires_in),
      refreshExpiresAt: token.refresh_expires_in
        ? now + secondsToMilliseconds(token.refresh_expires_in)
        : previous.refreshExpiresAt || now,
      accountLabel:
        claims.name ||
        claims.preferred_username ||
        claims.email ||
        previous.accountLabel ||
        previous.username,
      username: claims.preferred_username || claims.email || previous.username,
    }
  }

  async readSession(repositoryId) {
    const stored = await this.secrets.get(secretKey(repositoryId))
    if (!stored) return undefined
    try {
      return JSON.parse(stored)
    } catch {
      await this.secrets.delete(secretKey(repositoryId))
      return undefined
    }
  }

  writeSession(repositoryId, session) {
    return this.secrets.store(secretKey(repositoryId), JSON.stringify(session))
  }
}

function requireRepository(input) {
  const repository = input?.repository
  if (!repository || typeof repository.id !== 'string' || !repository.id.trim()) {
    throw new Error('ROHub authentication requires a repository connection id.')
  }
  return repository
}

function secretKey(repositoryId) {
  return `repository.${repositoryId}.authentication`
}

function authenticationResult(session) {
  return {
    authenticated: true,
    accountLabel: session.accountLabel || session.username,
    expirationDate: new Date(session.accessExpiresAt).toISOString(),
    refreshExpirationDate: new Date(session.refreshExpiresAt).toISOString(),
  }
}

function secondsToMilliseconds(value) {
  const seconds = Number(value)
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0
}

function decodeJwtPayload(token) {
  try {
    const payload = String(token).split('.')[1]
    if (!payload) return {}
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return {}
  }
}

async function readPayload(response) {
  const text = await response.text()
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch {
    return { error: text }
  }
}

module.exports = {
  DEFAULT_CLIENT_ID,
  DEFAULT_TOKEN_URL,
  PROMPT_CREDENTIALS_COMMAND,
  RohubAuthenticationError,
  RohubAuthenticationService,
  decodeJwtPayload,
  secretKey,
}
