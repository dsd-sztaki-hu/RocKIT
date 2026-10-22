// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { Deferred } from '@theia/core/lib/common/promise-util'
import { createHash, randomBytes } from 'crypto'
import { createServer, IncomingMessage, Server, ServerResponse } from 'http'
import { inject, injectable } from 'inversify'
import { SecureStorageService } from 'rockit-common/lib/common/secure-storage-protocol'
import {
  GoogleDriveAuthorization,
  GoogleDriveImportResult,
  GoogleDriveOAuthServer,
} from '../common/google-drive-oauth-protocol'
import { GoogleDriveImporter } from './google-drive-importer'

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
const GOOGLE_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file'
const CALLBACK_PATH = '/oauth/google-drive'
const AUTH_TIMEOUT_MS = 5 * 60 * 1000
const KEYTAR_SERVICE = 'RocKIT.GoogleDrive'
const KEYTAR_ACCOUNT = 'oauth-tokens'
const CLIENT_SECRET_ENV = 'ROCKIT_GOOGLE_OAUTH_CLIENT_SECRET'

interface GoogleTokenResponse {
  access_token: string
  expires_in: number
  refresh_token?: string
  scope: string
  token_type: string
}

interface GoogleTokenErrorResponse {
  error?: string
  error_description?: string
}

interface PendingSelection {
  readonly selectedItemCount: Deferred<number>
  accessToken?: string
  fileIds?: string[]
}

@injectable()
export class GoogleDriveOAuthServerImpl implements GoogleDriveOAuthServer {
  @inject(SecureStorageService)
  protected readonly secureStorage: SecureStorageService

  @inject(GoogleDriveImporter)
  protected readonly importer: GoogleDriveImporter

  protected activeServer: Server | undefined
  protected activeTimeout: ReturnType<typeof setTimeout> | undefined
  protected activeRequestId: string | undefined
  protected readonly pendingSelections = new Map<string, PendingSelection>()

  async startAuthorization(clientId: string): Promise<GoogleDriveAuthorization> {
    this.cancelActiveAuthorization()

    const clientSecret = process.env[CLIENT_SECRET_ENV]?.trim()
    if (!clientSecret) {
      throw new Error(`${CLIENT_SECRET_ENV} is not configured.`)
    }

    const requestId = this.randomBase64Url(18)
    const selectedItemCount = new Deferred<number>()
    void selectedItemCount.promise.catch(() => undefined)
    this.pendingSelections.set(requestId, { selectedItemCount })
    this.activeRequestId = requestId
    const state = this.randomBase64Url(32)
    const codeVerifier = this.randomBase64Url(64)
    const codeChallenge = this.base64Url(
      createHash('sha256').update(codeVerifier).digest(),
    )

    const server = createServer((request, response) => {
      void this.handleCallback(
        request,
        response,
        clientId,
        clientSecret,
        state,
        codeVerifier,
        requestId,
      )
    })
    let port: number
    try {
      port = await this.listen(server)
    } catch (error) {
      this.pendingSelections.delete(requestId)
      this.activeRequestId = undefined
      throw error
    }
    this.activeServer = server
    this.activeTimeout = setTimeout(() => {
      this.rejectSelection(requestId, new Error('Google Drive authorization timed out.'))
      this.closeActiveServer()
    }, AUTH_TIMEOUT_MS)

    const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`
    const authorizationUrl = new URL(GOOGLE_AUTH_URL)
    authorizationUrl.searchParams.set('client_id', clientId)
    authorizationUrl.searchParams.set('redirect_uri', redirectUri)
    authorizationUrl.searchParams.set('response_type', 'code')
    authorizationUrl.searchParams.set('scope', GOOGLE_DRIVE_SCOPE)
    authorizationUrl.searchParams.set('access_type', 'offline')
    authorizationUrl.searchParams.set('prompt', 'consent')
    authorizationUrl.searchParams.set('trigger_onepick', 'true')
    authorizationUrl.searchParams.set('allow_multiple', 'true')
    authorizationUrl.searchParams.set('allow_folder_selection', 'true')
    authorizationUrl.searchParams.set('state', state)
    authorizationUrl.searchParams.set('code_challenge', codeChallenge)
    authorizationUrl.searchParams.set('code_challenge_method', 'S256')

    return { authorizationUrl: authorizationUrl.toString(), requestId }
  }

  async waitForSelection(requestId: string): Promise<number> {
    const pendingSelection = this.pendingSelections.get(requestId)
    if (!pendingSelection) {
      throw new Error('The Google Drive selection request is no longer available.')
    }
    try {
      return await pendingSelection.selectedItemCount.promise
    } catch (error) {
      this.pendingSelections.delete(requestId)
      throw error
    }
  }

  async importSelection(
    requestId: string,
    destinationUri: string,
  ): Promise<GoogleDriveImportResult> {
    const selection = this.pendingSelections.get(requestId)
    if (!selection?.accessToken || !selection.fileIds) {
      throw new Error('The Google Drive selection is not ready to import.')
    }
    try {
      return await this.importer.import(
        selection.accessToken,
        selection.fileIds,
        destinationUri,
      )
    } finally {
      this.pendingSelections.delete(requestId)
    }
  }

  async cancelSelection(requestId: string): Promise<void> {
    const selection = this.pendingSelections.get(requestId)
    if (selection?.selectedItemCount.state === 'unresolved') {
      selection.selectedItemCount.reject(new Error('Google Drive import was cancelled.'))
    }
    this.pendingSelections.delete(requestId)
    if (this.activeRequestId === requestId) {
      this.closeActiveServer()
    }
  }

  protected async handleCallback(
    request: IncomingMessage,
    response: ServerResponse,
    clientId: string,
    clientSecret: string,
    expectedState: string,
    codeVerifier: string,
    requestId: string,
  ): Promise<void> {
    const requestUrl = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (requestUrl.pathname !== CALLBACK_PATH) {
      this.respond(response, 404, 'Not found')
      return
    }

    if (requestUrl.searchParams.get('state') !== expectedState) {
      this.respond(response, 400, 'Google Drive authorization state did not match.')
      this.rejectSelection(
        requestId,
        new Error('Google Drive authorization state did not match.'),
      )
      this.closeActiveServer()
      return
    }

    const error = requestUrl.searchParams.get('error')
    if (error) {
      this.respond(response, 400, `Google Drive authorization failed: ${error}`)
      this.rejectSelection(
        requestId,
        new Error(`Google Drive authorization failed: ${error}`),
      )
      this.closeActiveServer()
      return
    }

    const code = requestUrl.searchParams.get('code')
    if (!code) {
      this.respond(response, 400, 'Google Drive did not return an authorization code.')
      this.rejectSelection(
        requestId,
        new Error('Google Drive did not return an authorization code.'),
      )
      this.closeActiveServer()
      return
    }

    const pickedFileIds = (requestUrl.searchParams.get('picked_file_ids') ?? '')
      .split(',')
      .map((fileId) => fileId.trim())
      .filter(Boolean)
    if (pickedFileIds.length === 0) {
      this.respond(response, 400, 'No Google Drive files or folders were selected.')
      this.rejectSelection(
        requestId,
        new Error('No Google Drive files or folders were selected.'),
      )
      this.closeActiveServer()
      return
    }

    const address = this.activeServer?.address()
    if (!address || typeof address === 'string') {
      this.respond(response, 500, 'The Google Drive callback server is unavailable.')
      this.rejectSelection(
        requestId,
        new Error('The Google Drive callback server is unavailable.'),
      )
      this.closeActiveServer()
      return
    }

    const redirectUri = `http://127.0.0.1:${address.port}${CALLBACK_PATH}`
    try {
      const tokens = await this.exchangeCode(
        clientId,
        clientSecret,
        code,
        codeVerifier,
        redirectUri,
      )
      await this.secureStorage.setPassword(
        KEYTAR_SERVICE,
        KEYTAR_ACCOUNT,
        JSON.stringify({ ...tokens, obtainedAt: Date.now(), pickedFileIds }),
      )
      this.respond(
        response,
        200,
        `RocKIT received ${pickedFileIds.length} selected item(s). Return to RocKIT to choose where to save them.`,
      )
      this.closeActiveServer()
      const selection = this.pendingSelections.get(requestId)
      if (!selection) {
        throw new Error('The Google Drive selection request is no longer available.')
      }
      selection.accessToken = tokens.access_token
      selection.fileIds = pickedFileIds
      selection.selectedItemCount.resolve(pickedFileIds.length)
    } catch (exchangeError) {
      console.error('Google Drive authorization failed:', exchangeError)
      if (!response.headersSent) {
        this.respond(response, 500, 'RocKIT could not finish connecting to Google Drive.')
      }
      this.rejectSelection(requestId, exchangeError)
    } finally {
      this.closeActiveServer()
    }
  }

  protected async exchangeCode(
    clientId: string,
    clientSecret: string,
    code: string,
    codeVerifier: string,
    redirectUri: string,
  ): Promise<GoogleTokenResponse> {
    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      code_verifier: codeVerifier,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
    })
    const response = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    })
    if (!response.ok) {
      const responseBody = await response.text().catch(() => '')
      let detail = responseBody.trim().slice(0, 500)
      try {
        const tokenError = JSON.parse(responseBody) as GoogleTokenErrorResponse
        detail = [tokenError.error, tokenError.error_description]
          .filter((value): value is string => Boolean(value))
          .join(': ')
      } catch {
        // Keep the plain response body when Google did not return JSON.
      }
      throw new Error(
        `Google token endpoint returned HTTP ${response.status}${detail ? `: ${detail}` : ''}.`,
      )
    }
    return (await response.json()) as GoogleTokenResponse
  }

  protected listen(server: Server): Promise<number> {
    return new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        const address = server.address()
        if (!address || typeof address === 'string') {
          reject(new Error('Could not determine the Google Drive callback port.'))
          return
        }
        resolve(address.port)
      })
    })
  }

  protected closeActiveServer(): void {
    if (this.activeTimeout) {
      clearTimeout(this.activeTimeout)
      this.activeTimeout = undefined
    }
    this.activeServer?.close()
    this.activeServer = undefined
    this.activeRequestId = undefined
  }

  protected cancelActiveAuthorization(): void {
    if (this.activeRequestId) {
      this.rejectSelection(
        this.activeRequestId,
        new Error('A newer Google Drive import replaced this request.'),
      )
    }
    this.closeActiveServer()
  }

  protected rejectSelection(requestId: string, error: unknown): void {
    this.pendingSelections.get(requestId)?.selectedItemCount.reject(error)
  }

  protected randomBase64Url(byteLength: number): string {
    return this.base64Url(randomBytes(byteLength))
  }

  protected base64Url(value: Buffer): string {
    return value
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '')
  }

  protected respond(response: ServerResponse, status: number, message: string): void {
    response.writeHead(status, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    response.end(message)
  }
}
