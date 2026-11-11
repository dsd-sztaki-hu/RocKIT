// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'
import type { IncomingMessage, Server, ServerResponse } from 'http'
import { SecureStorageService } from 'rockit-common/lib/common/secure-storage-protocol'
import { googleDriveWorkspaceUriFromHash } from '../src/common/google-drive-workspace-uri'
import { GoogleDriveOAuthServerImpl } from '../src/node/google-drive-oauth-server'

const FOLDER = 'application/vnd.google-apps.folder'
const DOCUMENT = 'application/vnd.google-apps.document'
const SHORTCUT = 'application/vnd.google-apps.shortcut'
const ROOT_ID = '1AbC_Def-XyZ'

interface FakeServerResponse {
  headersSent: boolean
  writeHead(status: number): FakeServerResponse
  end(content?: string): void
}

class MemorySecureStorage implements SecureStorageService {
  value: string | null = null
  readonly writes: string[] = []

  async setPassword(_service: string, _account: string, password: string): Promise<void> {
    this.value = password
    this.writes.push(password)
  }

  async getPassword(): Promise<string | null> {
    return this.value
  }

  async deletePassword(): Promise<boolean> {
    this.value = null
    return true
  }

  async findCredentials(): Promise<{ account: string; password: string }[]> {
    return []
  }
}

class CallbackTestServer extends GoogleDriveOAuthServerImpl {
  protected requestListener:
    | ((request: IncomingMessage, response: ServerResponse) => void)
    | undefined

  protected override async listen(server: Server): Promise<number> {
    this.requestListener = server.listeners('request')[0] as (
      request: IncomingMessage,
      response: ServerResponse,
    ) => void
    ;(
      server as unknown as {
        address: () => { address: string; family: string; port: number }
      }
    ).address = () => ({ address: '127.0.0.1', family: 'IPv4', port: 43123 })
    return 43123
  }

  protected override closeActiveServer(): void {
    if (this.activeTimeout) {
      clearTimeout(this.activeTimeout)
      this.activeTimeout = undefined
    }
    this.activeServer = undefined
    this.activeRequestId = undefined
  }

  invokeCallback(url: URL): Promise<string> {
    return new Promise((resolve, reject) => {
      if (!this.requestListener) {
        reject(new Error('OAuth callback listener was not registered.'))
        return
      }
      const response: FakeServerResponse = {
        headersSent: false,
        writeHead(status: number): FakeServerResponse {
          response.headersSent = true
          if (status >= 400) {
            reject(new Error(`OAuth callback returned HTTP ${status}.`))
          }
          return response
        },
        end(content?: string): void {
          resolve(content ?? '')
        },
      }
      this.requestListener(
        { url: `${url.pathname}${url.search}` } as IncomingMessage,
        response as unknown as ServerResponse,
      )
    })
  }
}

const jsonResponse = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

const authorize = (
  server: GoogleDriveOAuthServerImpl,
  storage = new MemorySecureStorage(),
): MemorySecureStorage => {
  storage.value = JSON.stringify({
    access_token: 'access-token',
    expires_in: 3600,
    scope: 'drive',
    token_type: 'Bearer',
    clientId: 'client-id',
    obtainedAt: Date.now(),
  })
  ;(server as unknown as { secureStorage: SecureStorageService }).secureStorage = storage
  return storage
}

describe('GoogleDriveOAuthServerImpl connection', () => {
  const originalFetch = globalThis.fetch
  const originalSecret = process.env.ROCKIT_GOOGLE_OAUTH_CLIENT_SECRET
  const originalBrowserSecret =
    process.env.ROCKIT_GOOGLE_OAUTH_BROWSER_CLIENT_SECRET

  afterEach(() => {
    globalThis.fetch = originalFetch
    if (originalSecret === undefined) {
      delete process.env.ROCKIT_GOOGLE_OAUTH_CLIENT_SECRET
    } else {
      process.env.ROCKIT_GOOGLE_OAUTH_CLIENT_SECRET = originalSecret
    }
    if (originalBrowserSecret === undefined) {
      delete process.env.ROCKIT_GOOGLE_OAUTH_BROWSER_CLIENT_SECRET
    } else {
      process.env.ROCKIT_GOOGLE_OAUTH_BROWSER_CLIENT_SECRET =
        originalBrowserSecret
    }
    jest.restoreAllMocks()
  })

  test('completes the loopback OAuth callback and stores tokens securely', async () => {
    process.env.ROCKIT_GOOGLE_OAUTH_CLIENT_SECRET = 'client-secret'
    const storage = new MemorySecureStorage()
    const server = new CallbackTestServer()
    ;(server as unknown as { secureStorage: SecureStorageService }).secureStorage =
      storage
    const authorizationReady = jest.fn(async () => undefined)
    server.setClient({ authorizationReady })
    globalThis.fetch = jest.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe('https://oauth2.googleapis.com/token')
      return jsonResponse({
        access_token: 'new-access-token',
        expires_in: 3600,
        refresh_token: 'refresh-token',
        scope: 'https://www.googleapis.com/auth/drive',
        token_type: 'Bearer',
      })
    }) as typeof fetch

    const authorization = await server.startAuthorization('desktop-client-id')
    const authorizationUrl = new URL(authorization.authorizationUrl)
    expect(authorizationUrl.searchParams.get('scope')).toBe(
      'https://www.googleapis.com/auth/drive',
    )
    expect(authorizationUrl.searchParams.get('code_challenge_method')).toBe('S256')

    const redirectUri = authorizationUrl.searchParams.get('redirect_uri')
    const state = authorizationUrl.searchParams.get('state')
    if (!redirectUri || !state) {
      throw new Error('OAuth authorization URL is missing callback parameters.')
    }
    const callbackUrl = new URL(redirectUri)
    callbackUrl.searchParams.set('code', 'authorization-code')
    callbackUrl.searchParams.set('state', state)
    const ready = server.waitForAuthorization(authorization.requestId)
    const callbackPage = await server.invokeCallback(callbackUrl)
    await ready

    expect(callbackPage).toContain('Google Drive is connected')
    expect(authorizationReady).toHaveBeenCalledWith(authorization.requestId)
    expect(JSON.parse(storage.value ?? '{}')).toMatchObject({
      access_token: 'new-access-token',
      refresh_token: 'refresh-token',
      clientId: 'desktop-client-id',
      clientSecretEnv: 'ROCKIT_GOOGLE_OAUTH_CLIENT_SECRET',
    })
  })

  test('completes browser OAuth through the configured origin callback', async () => {
    process.env.ROCKIT_GOOGLE_OAUTH_BROWSER_CLIENT_SECRET = 'browser-secret'
    const storage = new MemorySecureStorage()
    const server = new GoogleDriveOAuthServerImpl()
    ;(server as unknown as { secureStorage: SecureStorageService }).secureStorage =
      storage
    const authorizationReady = jest.fn(async () => undefined)
    server.setClient({ authorizationReady })
    let tokenRequest: URLSearchParams | undefined
    globalThis.fetch = jest.fn(async (_input: string | URL | Request, init) => {
      tokenRequest = init?.body as URLSearchParams
      return jsonResponse({
        access_token: 'browser-access-token',
        expires_in: 3600,
        refresh_token: 'browser-refresh-token',
        scope: 'https://www.googleapis.com/auth/drive',
        token_type: 'Bearer',
      })
    }) as typeof fetch

    const authorization = await server.startAuthorization(
      'browser-client-id',
      false,
      'http://localhost:3000/oauth/google-drive',
    )
    const authorizationUrl = new URL(authorization.authorizationUrl)
    const ready = server.waitForAuthorization(authorization.requestId)
    const result = await server.completeBrowserAuthorization(
      authorizationUrl.searchParams.get('state') ?? undefined,
      'browser-authorization-code',
      undefined,
    )
    await ready

    expect(authorizationUrl.searchParams.get('redirect_uri')).toBe(
      'http://localhost:3000/oauth/google-drive',
    )
    expect(result.status).toBe(200)
    expect(result.body).toContain('window.close()')
    expect(tokenRequest?.get('client_secret')).toBe('browser-secret')
    expect(tokenRequest?.get('redirect_uri')).toBe(
      'http://localhost:3000/oauth/google-drive',
    )
    expect(authorizationReady).toHaveBeenCalledWith(authorization.requestId)
    expect(JSON.parse(storage.value ?? '{}')).toMatchObject({
      access_token: 'browser-access-token',
      clientId: 'browser-client-id',
      clientSecretEnv: 'ROCKIT_GOOGLE_OAUTH_BROWSER_CLIENT_SECRET',
    })
  })

  test('rejects unsafe browser OAuth redirect URIs', async () => {
    process.env.ROCKIT_GOOGLE_OAUTH_BROWSER_CLIENT_SECRET = 'browser-secret'
    const server = new GoogleDriveOAuthServerImpl()
    ;(server as unknown as { secureStorage: SecureStorageService }).secureStorage =
      new MemorySecureStorage()

    await expect(
      server.startAuthorization(
        'browser-client-id',
        false,
        'javascript:alert(1)',
      ),
    ).rejects.toThrow('Invalid Google Drive browser redirect URI')
  })

  test('refreshes an expired connection before listing folders', async () => {
    process.env.ROCKIT_GOOGLE_OAUTH_CLIENT_SECRET = 'client-secret'
    const server = new GoogleDriveOAuthServerImpl()
    const storage = authorize(server)
    storage.value = JSON.stringify({
      access_token: 'expired-token',
      expires_in: 1,
      refresh_token: 'refresh-token',
      scope: 'drive',
      token_type: 'Bearer',
      clientId: 'desktop-client-id',
      obtainedAt: 0,
    })
    const requests: Array<{ authorization?: string; url: string }> = []
    globalThis.fetch = jest.fn(async (input: string | URL | Request, init) => {
      const url = String(input)
      requests.push({
        authorization: new Headers(init?.headers).get('Authorization') ?? undefined,
        url,
      })
      if (url.includes('oauth2.googleapis.com/token')) {
        return jsonResponse({ access_token: 'refreshed-token', expires_in: 3600 })
      }
      return jsonResponse({
        files: [{ id: 'folder', name: 'Dataset', mimeType: FOLDER }],
      })
    }) as typeof fetch

    await expect(server.listFolders('root')).resolves.toEqual([
      { id: 'folder', name: 'Dataset' },
    ])
    expect(requests[1].authorization).toBe('Bearer refreshed-token')
    expect(JSON.parse(storage.writes[storage.writes.length - 1] ?? '{}')).toMatchObject({
      access_token: 'refreshed-token',
      refresh_token: 'refresh-token',
    })
  })

  test('reports disconnected and expired stored authorization states', async () => {
    const server = new GoogleDriveOAuthServerImpl()
    const storage = new MemorySecureStorage()
    ;(server as unknown as { secureStorage: SecureStorageService }).secureStorage =
      storage

    await expect(server.getConnectionStatus()).resolves.toEqual({
      state: 'disconnected',
    })

    storage.value = JSON.stringify({
      access_token: 'expired-token',
      expires_in: 1,
      scope: 'drive',
      token_type: 'Bearer',
      clientId: 'desktop-client-id',
      obtainedAt: 0,
    })
    await expect(server.getConnectionStatus()).resolves.toEqual({ state: 'expired' })
  })

  test('requires reauthorization for an older read-only Drive session', async () => {
    const server = new GoogleDriveOAuthServerImpl()
    const storage = new MemorySecureStorage()
    storage.value = JSON.stringify({
      access_token: 'old-access-token',
      expires_in: 3600,
      scope:
        'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file',
      token_type: 'Bearer',
      clientId: 'desktop-client-id',
      obtainedAt: Date.now(),
    })
    ;(server as unknown as { secureStorage: SecureStorageService }).secureStorage =
      storage

    await expect(server.getConnectionStatus()).resolves.toEqual({
      state: 'expired',
    })
    await expect(server.listFolders('root')).rejects.toThrow(
      'authorization must be updated to allow saving',
    )
  })

  test('reports a rejected refresh token as expired authorization', async () => {
    process.env.ROCKIT_GOOGLE_OAUTH_CLIENT_SECRET = 'client-secret'
    const server = new GoogleDriveOAuthServerImpl()
    const storage = authorize(server)
    storage.value = JSON.stringify({
      access_token: 'expired-token',
      expires_in: 1,
      refresh_token: 'rejected-refresh-token',
      scope: 'drive',
      token_type: 'Bearer',
      clientId: 'desktop-client-id',
      obtainedAt: 0,
    })
    globalThis.fetch = jest.fn(async () =>
      jsonResponse({ error: 'invalid_grant' }, 400),
    ) as typeof fetch

    await expect(server.getConnectionStatus()).resolves.toEqual({ state: 'expired' })
  })

  test('forces the account chooser when switching Google accounts', async () => {
    process.env.ROCKIT_GOOGLE_OAUTH_CLIENT_SECRET = 'client-secret'
    const server = new CallbackTestServer()
    ;(server as unknown as { secureStorage: SecureStorageService }).secureStorage =
      new MemorySecureStorage()

    const authorization = await server.startAuthorization('desktop-client-id', true)
    const authorizationUrl = new URL(authorization.authorizationUrl)

    expect(authorizationUrl.searchParams.get('prompt')).toContain('select_account')
    await server.cancelAuthorization(authorization.requestId)
  })

  test('removes securely stored authorization when disconnecting', async () => {
    const server = new GoogleDriveOAuthServerImpl()
    const storage = authorize(server)

    await expect(server.getConnectionStatus()).resolves.toEqual({
      state: 'connected',
    })
    await server.disconnect()

    expect(storage.value).toBeNull()
    await expect(server.getConnectionStatus()).resolves.toEqual({
      state: 'disconnected',
    })
  })
})

describe('GoogleDriveOAuthServerImpl virtual filesystem', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    jest.restoreAllMocks()
  })

  test('preserves case-sensitive Drive IDs across workspace creation and restart', async () => {
    const server = new GoogleDriveOAuthServerImpl()
    authorize(server)
    const urls: string[] = []
    globalThis.fetch = jest.fn(async (input: string | URL | Request) => {
      urls.push(String(input))
      return jsonResponse({
        id: ROOT_ID,
        name: 'Spanyol',
        mimeType: FOLDER,
        createdTime: '2026-01-01T00:00:00Z',
        modifiedTime: '2026-01-01T00:00:00Z',
      })
    }) as typeof fetch

    const workspace = await server.getFolderWorkspaceUri({
      id: ROOT_ID,
      name: 'Spanyol',
    })
    const restored = googleDriveWorkspaceUriFromHash(`#${encodeURI(workspace)}`)
    expect(restored).toBe(workspace)
    if (!restored) {
      throw new Error('Google Drive workspace URI was not restored from the hash.')
    }
    await expect(server.stat(new URI(restored).toString())).resolves.toMatchObject({
      name: 'Spanyol',
      type: 'directory',
    })
    expect(urls[0]).toContain(`/files/${ROOT_ID}`)
    expect(urls[0]).not.toContain(ROOT_ID.toLowerCase())
  })

  test('paginates a large folder, supports nested folders, and maps Google Docs', async () => {
    const server = new GoogleDriveOAuthServerImpl()
    authorize(server)
    const firstPage = [
      { id: 'nested', name: 'Nested', mimeType: FOLDER },
      { id: 'doc', name: 'Report', mimeType: DOCUMENT },
      ...Array.from({ length: 998 }, (_, index) => ({
        id: `first-${index}`,
        name: `first-${index}.txt`,
        mimeType: 'text/plain',
        size: '1',
      })),
    ]
    const secondPage = [
      ...Array.from({ length: 205 }, (_, index) => ({
        id: `second-${index}`,
        name: `second-${index}.txt`,
        mimeType: 'text/plain',
        size: '1',
      })),
      { id: 'shortcut', name: 'Hidden shortcut', mimeType: SHORTCUT },
    ]
    const listRequests: string[] = []
    globalThis.fetch = jest.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith(`/files/${ROOT_ID}`)) {
        return jsonResponse({ id: ROOT_ID, name: 'Dataset', mimeType: FOLDER })
      }
      listRequests.push(url.toString())
      const query = url.searchParams.get('q') ?? ''
      if (query.includes("'nested' in parents")) {
        return jsonResponse({
          files: [
            {
              id: 'nested-file',
              name: 'inside.csv',
              mimeType: 'text/csv',
              version: '7',
            },
          ],
        })
      }
      if (url.searchParams.get('pageToken') === 'page-2') {
        return jsonResponse({ files: secondPage })
      }
      return jsonResponse({ nextPageToken: 'page-2', files: firstPage })
    }) as typeof fetch

    const workspace = new URI(
      await server.getFolderWorkspaceUri({ id: ROOT_ID, name: 'Dataset' }),
    )
    const rootEntries = await server.readDirectory(workspace.toString())
    expect(rootEntries).toHaveLength(1205)
    expect(rootEntries).toContainEqual(expect.objectContaining({ name: 'Report.docx' }))
    expect(rootEntries.some((entry) => entry.name === 'Hidden shortcut')).toBe(false)
    await expect(
      server.readDirectory(workspace.resolve('Nested').toString()),
    ).resolves.toContainEqual(expect.objectContaining({ name: 'inside.csv' }))
    const tree = await server.scanTree(workspace.toString())
    expect(tree).toHaveLength(1206)
    expect(tree).toContainEqual(
      expect.objectContaining({
        identity: {
          providerId: 'google-drive',
          rootId: ROOT_ID,
          fileId: 'nested-file',
          path: 'Nested/inside.csv',
          revision: 'version:7',
          modifiedAt: undefined,
        },
      }),
    )
    expect(tree).toContainEqual(
      expect.objectContaining({
        identity: expect.objectContaining({ path: 'Report.docx' }),
      }),
    )
    await expect(
      server.getResourceIdentity(
        new URI(workspace.toString()).resolve('Nested/inside.csv').toString(),
      ),
    ).resolves.toEqual({
      providerId: 'google-drive',
      rootId: ROOT_ID,
      fileId: 'nested-file',
      path: 'Nested/inside.csv',
      revision: 'version:7',
      modifiedAt: undefined,
    })
    expect(listRequests.some((url) => url.includes('pageToken=page-2'))).toBe(true)
  })

  test('uses a change cursor and rescans only for mounted-tree changes', async () => {
    const server = new GoogleDriveOAuthServerImpl()
    authorize(server)
    let rootListingCount = 0
    const requestedChangeTokens: string[] = []
    globalThis.fetch = jest.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/changes/startPageToken')) {
        return jsonResponse({ startPageToken: 'cursor-1' })
      }
      if (url.pathname.endsWith('/changes')) {
        const pageToken = url.searchParams.get('pageToken') ?? ''
        requestedChangeTokens.push(pageToken)
        if (pageToken === 'cursor-1') {
          return jsonResponse({
            changes: [
              {
                fileId: 'outside-file',
                file: {
                  id: 'outside-file',
                  name: 'outside.txt',
                  mimeType: 'text/plain',
                  parents: ['outside-folder'],
                },
              },
            ],
            nextPageToken: 'cursor-1-page-2',
          })
        }
        if (pageToken === 'cursor-1-page-2') {
          return jsonResponse({ changes: [], newStartPageToken: 'cursor-2' })
        }
        return jsonResponse({
          changes: [
            {
              fileId: 'new-file',
              file: {
                id: 'new-file',
                name: 'new.txt',
                mimeType: 'text/plain',
                parents: [ROOT_ID],
              },
            },
          ],
          newStartPageToken: 'cursor-3',
        })
      }
      if (url.pathname.endsWith(`/files/${ROOT_ID}`)) {
        return jsonResponse({ id: ROOT_ID, name: 'Dataset', mimeType: FOLDER })
      }
      if (url.pathname.endsWith('/files')) {
        ++rootListingCount
        return jsonResponse({
          files: [
            { id: 'existing-file', name: 'existing.txt', mimeType: 'text/plain' },
            ...(rootListingCount > 1
              ? [{ id: 'new-file', name: 'new.txt', mimeType: 'text/plain' }]
              : []),
          ],
        })
      }
      throw new Error(`Unexpected Drive request: ${url}`)
    }) as typeof fetch

    const workspace = new URI(
      await server.getFolderWorkspaceUri({ id: ROOT_ID, name: 'Dataset' }),
    ).toString()

    await expect(server.refreshTree(workspace, true)).resolves.toEqual({
      entries: [
        expect.objectContaining({
          identity: expect.objectContaining({ path: 'existing.txt' }),
        }),
      ],
    })
    await expect(server.refreshTree(workspace)).resolves.toEqual({})
    expect(rootListingCount).toBe(1)

    await expect(server.refreshTree(workspace)).resolves.toEqual({
      entries: [
        expect.objectContaining({
          identity: expect.objectContaining({ path: 'existing.txt' }),
        }),
        expect.objectContaining({
          identity: expect.objectContaining({ path: 'new.txt' }),
        }),
      ],
    })
    expect(rootListingCount).toBe(2)
    expect(requestedChangeTokens).toEqual([
      'cursor-1',
      'cursor-1-page-2',
      'cursor-2',
    ])
  })

  test('exports a native Google Doc only when its content is opened', async () => {
    const server = new GoogleDriveOAuthServerImpl()
    authorize(server)
    const requests: string[] = []
    globalThis.fetch = jest.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      requests.push(url.toString())
      if (url.pathname.endsWith(`/files/${ROOT_ID}`)) {
        return jsonResponse({ id: ROOT_ID, name: 'Dataset', mimeType: FOLDER })
      }
      if (url.pathname.endsWith('/files')) {
        return jsonResponse({
          files: [{ id: 'doc-id', name: 'Report', mimeType: DOCUMENT }],
        })
      }
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 })
    }) as typeof fetch

    const workspace = new URI(
      await server.getFolderWorkspaceUri({ id: ROOT_ID, name: 'Dataset' }),
    )
    await expect(
      server.readFile(workspace.resolve('Report.docx').toString()),
    ).resolves.toEqual(new Uint8Array([1, 2, 3]))
    const exportUrl = requests.find((url) => url.includes('/export'))
    expect(exportUrl).toContain(
      'application%2Fvnd.openxmlformats-officedocument.wordprocessingml.document',
    )
  })

  test('renames a Google Drive item and keeps native document extensions virtual', async () => {
    const server = new GoogleDriveOAuthServerImpl()
    authorize(server)
    let listRequest = 0
    let update:
      | { body: Record<string, unknown>; method: string; url: URL }
      | undefined
    globalThis.fetch = jest.fn(async (input: string | URL | Request, init = {}) => {
      const url = new URL(String(input))
      const method = init.method ?? 'GET'
      if (url.pathname.endsWith(`/files/${ROOT_ID}`)) {
        return jsonResponse({ id: ROOT_ID, name: 'Dataset', mimeType: FOLDER })
      }
      if (url.pathname.endsWith('/files') && method === 'GET') {
        ++listRequest
        return jsonResponse({
          files:
            listRequest === 1
              ? [{ id: 'doc-id', name: 'Report', mimeType: DOCUMENT }]
              : [],
        })
      }
      if (url.pathname.endsWith('/files/doc-id') && method === 'PATCH') {
        update = {
          body: JSON.parse(String(init.body)) as Record<string, unknown>,
          method,
          url,
        }
        return jsonResponse({
          id: 'doc-id',
          name: 'Summary',
          mimeType: DOCUMENT,
          version: '2',
        })
      }
      throw new Error(`Unexpected Drive request: ${method} ${url}`)
    }) as typeof fetch
    const workspace = new URI(
      await server.getFolderWorkspaceUri({ id: ROOT_ID, name: 'Dataset' }),
    )

    await server.rename(
      workspace.resolve('Report.docx').toString(),
      workspace.resolve('Summary.docx').toString(),
    )

    expect(update?.method).toBe('PATCH')
    expect(update?.body).toEqual({ name: 'Summary' })
    expect(update?.url.searchParams.has('addParents')).toBe(false)
    expect(update?.url.searchParams.has('removeParents')).toBe(false)
    expect(update?.url.searchParams.get('supportsAllDrives')).toBe('true')
  })

  test('moves an item between Google Drive folders by updating its parent', async () => {
    const server = new GoogleDriveOAuthServerImpl()
    authorize(server)
    let updateUrl: URL | undefined
    globalThis.fetch = jest.fn(async (input: string | URL | Request, init = {}) => {
      const url = new URL(String(input))
      const method = init.method ?? 'GET'
      if (url.pathname.endsWith(`/files/${ROOT_ID}`)) {
        return jsonResponse({ id: ROOT_ID, name: 'Dataset', mimeType: FOLDER })
      }
      if (url.pathname.endsWith('/files') && method === 'GET') {
        const query = url.searchParams.get('q') ?? ''
        if (query.includes(`'${ROOT_ID}' in parents`)) {
          return jsonResponse({
            files: [
              { id: 'old-folder', name: 'Old', mimeType: FOLDER },
              { id: 'new-folder', name: 'New', mimeType: FOLDER },
            ],
          })
        }
        if (query.includes("'old-folder' in parents")) {
          return jsonResponse({
            files: [{ id: 'file-id', name: 'data.csv', mimeType: 'text/csv' }],
          })
        }
        if (query.includes("'new-folder' in parents")) {
          return jsonResponse({ files: [] })
        }
      }
      if (url.pathname.endsWith('/files/file-id') && method === 'PATCH') {
        updateUrl = url
        return jsonResponse({
          id: 'file-id',
          name: 'data.csv',
          mimeType: 'text/csv',
          version: '2',
        })
      }
      throw new Error(`Unexpected Drive request: ${method} ${url}`)
    }) as typeof fetch
    const workspace = new URI(
      await server.getFolderWorkspaceUri({ id: ROOT_ID, name: 'Dataset' }),
    )

    await server.rename(
      workspace.resolve('Old/data.csv').toString(),
      workspace.resolve('New/data.csv').toString(),
    )

    expect(updateUrl?.searchParams.get('addParents')).toBe('new-folder')
    expect(updateUrl?.searchParams.get('removeParents')).toBe('old-folder')
  })

  test('rejects moving a Google Drive folder inside itself', async () => {
    const server = new GoogleDriveOAuthServerImpl()
    authorize(server)
    globalThis.fetch = jest.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith(`/files/${ROOT_ID}`)) {
        return jsonResponse({ id: ROOT_ID, name: 'Dataset', mimeType: FOLDER })
      }
      if (url.pathname.endsWith('/files')) {
        return jsonResponse({
          files: [{ id: 'folder-id', name: 'Folder', mimeType: FOLDER }],
        })
      }
      throw new Error(`Unexpected Drive request: ${url}`)
    }) as typeof fetch
    const workspace = new URI(
      await server.getFolderWorkspaceUri({ id: ROOT_ID, name: 'Dataset' }),
    )

    await expect(
      server.rename(
        workspace.resolve('Folder').toString(),
        workspace.resolve('Folder/Nested/Folder').toString(),
      ),
    ).rejects.toThrow('cannot be moved inside itself')
  })

  test('creates the technical files used by the standard RO-Crate recovery dialog', async () => {
    const server = new GoogleDriveOAuthServerImpl()
    authorize(server)
    let rockitFolderExists = false
    const writes: Array<{ body: string; method: string; url: string }> = []
    globalThis.fetch = jest.fn(async (input: string | URL | Request, init = {}) => {
      const url = new URL(String(input))
      const method = init.method ?? 'GET'
      if (url.pathname.endsWith(`/files/${ROOT_ID}`)) {
        return jsonResponse({ id: ROOT_ID, name: 'Dataset', mimeType: FOLDER })
      }
      if (url.pathname.endsWith('/files') && method === 'GET') {
        const query = url.searchParams.get('q') ?? ''
        if (query.includes(`'${ROOT_ID}' in parents`)) {
          return jsonResponse({
            files: rockitFolderExists
              ? [{ id: 'rockit-id', name: '.rockit', mimeType: FOLDER }]
              : [],
          })
        }
        return jsonResponse({ files: [] })
      }
      if (url.pathname === '/drive/v3/files' && method === 'POST') {
        rockitFolderExists = true
        return jsonResponse({ id: 'rockit-id' })
      }
      const body =
        init.body instanceof ArrayBuffer
          ? new TextDecoder().decode(new Uint8Array(init.body))
          : String(init.body ?? '')
      writes.push({ body, method, url: url.toString() })
      return jsonResponse({ id: 'created-file' })
    }) as typeof fetch

    const workspace = new URI(
      await server.getFolderWorkspaceUri({ id: ROOT_ID, name: 'Dataset' }),
    )
    await server.createDirectory(workspace.resolve('.rockit').toString())
    await server.writeFile(
      workspace.resolve('.rockit/ignored.txt').toString(),
      new TextEncoder().encode('.DS_Store\n'),
    )
    await server.writeFile(
      workspace.resolve('ro-crate-metadata.json').toString(),
      new TextEncoder().encode('{"@graph":[]}'),
    )

    expect(writes).toHaveLength(2)
    expect(writes[0].body).toContain('ignored.txt')
    expect(writes[0].body).toContain('.DS_Store')
    expect(writes[1].body).toContain('ro-crate-metadata.json')
    expect(writes[1].body).toContain('{"@graph":[]}')
  })

  test('detects a remote revision change before overwriting a file', async () => {
    const server = new GoogleDriveOAuthServerImpl()
    authorize(server)
    let remoteVersion = 1
    let patchRequests = 0
    globalThis.fetch = jest.fn(async (input: string | URL | Request, init = {}) => {
      const url = new URL(String(input))
      const method = init.method ?? 'GET'
      if (url.pathname.endsWith(`/files/${ROOT_ID}`)) {
        return jsonResponse({ id: ROOT_ID, name: 'Dataset', mimeType: FOLDER })
      }
      if (url.pathname.endsWith('/files') && method === 'GET') {
        return jsonResponse({
          files: [
            {
              id: 'metadata-id',
              name: 'ro-crate-metadata.json',
              mimeType: 'application/json',
              modifiedTime: `2026-11-03T10:00:0${remoteVersion}Z`,
              version: String(remoteVersion),
            },
          ],
        })
      }
      if (
        url.pathname.endsWith('/files/metadata-id') &&
        url.searchParams.get('alt') === 'media'
      ) {
        const name = remoteVersion === 1 ? 'Base name' : 'Drive name'
        return new Response(
          JSON.stringify({ '@graph': [{ '@id': './', name }] }),
          { status: 200 },
        )
      }
      if (url.pathname.endsWith('/files/metadata-id') && method === 'PATCH') {
        ++patchRequests
        ++remoteVersion
        return jsonResponse({
          id: 'metadata-id',
          name: 'ro-crate-metadata.json',
          mimeType: 'application/json',
          modifiedTime: `2026-11-03T10:00:0${remoteVersion}Z`,
          version: String(remoteVersion),
        })
      }
      throw new Error(`Unexpected Drive request: ${method} ${url}`)
    }) as typeof fetch

    const workspace = new URI(
      await server.getFolderWorkspaceUri({ id: ROOT_ID, name: 'Dataset' }),
    )
    const metadataUri = workspace.resolve('ro-crate-metadata.json').toString()
    await server.readFile(metadataUri)
    remoteVersion = 2

    await expect(server.getRemoteChange(metadataUri)).resolves.toEqual({
      name: 'ro-crate-metadata.json',
      modifiedTime: '2026-11-03T10:00:02Z',
      revision: 'metadata-id:version:2',
    })

    await expect(server.previewMetadataMerge(
      metadataUri,
      new TextEncoder().encode('{"@graph":[{"@id":"./","name":"Local name"}]}'),
      new TextEncoder().encode('{"@graph":[{"@id":"./","name":"Base name"}]}'),
    )).resolves.toMatchObject({
      status: 'conflict',
      conflict: { conflictingPaths: ['/@graph[@id="./"]/name'] },
    })
    expect(patchRequests).toBe(0)

    await expect(server.previewMetadataMerge(
      metadataUri,
      new TextEncoder().encode('{"@graph":[{"@id":"./","name":"Local name"}]}'),
      new TextEncoder().encode('{"@graph":[{"@id":"./","name":"Base name"}]}'),
      { '/@graph[@id="./"]/name': { source: 'remote' } },
    )).resolves.toMatchObject({
      status: 'merged',
      revision: 'metadata-id:version:2',
      metadataJson: `${JSON.stringify({
        '@graph': [{ '@id': './', name: 'Drive name' }],
      }, undefined, 2)}\n`,
    })

    await expect(
      server.writeFile(
        metadataUri,
        new TextEncoder().encode(
          '{"@graph":[{"@id":"./","name":"Local name"}]}',
        ),
      ),
    ).resolves.toEqual({
      status: 'conflict',
      conflict: {
        name: 'ro-crate-metadata.json',
        modifiedTime: '2026-11-03T10:00:02Z',
        revision: 'metadata-id:version:2',
        reviewRequired: true,
      },
    })
    expect(patchRequests).toBe(0)

    await expect(
      server.writeFile(
        metadataUri,
        new TextEncoder().encode(
          '{"@graph":[{"@id":"./","name":"Local name"}]}',
        ),
        true,
      ),
    ).resolves.toEqual({ status: 'written' })
    expect(patchRequests).toBe(1)

    remoteVersion = 4
    await expect(
      server.writeFile(
        metadataUri,
        new TextEncoder().encode(
          '{"@graph":[{"@id":"./","name":"Another local name"}]}',
        ),
      ),
    ).resolves.toMatchObject({ status: 'conflict' })
  })

  test('automatically merges non-overlapping RO-Crate metadata edits', async () => {
    const server = new GoogleDriveOAuthServerImpl()
    authorize(server)
    let remoteVersion = 1
    let uploadedMetadata: unknown
    const expectedMerged = {
      '@graph': [
        { '@id': './', name: 'Local name', description: 'Drive edit' },
      ],
    }
    globalThis.fetch = jest.fn(async (input: string | URL | Request, init = {}) => {
      const url = new URL(String(input))
      const method = init.method ?? 'GET'
      if (url.pathname.endsWith(`/files/${ROOT_ID}`)) {
        return jsonResponse({ id: ROOT_ID, name: 'Dataset', mimeType: FOLDER })
      }
      if (url.pathname.endsWith('/files') && method === 'GET') {
        return jsonResponse({
          files: [
            {
              id: 'metadata-id',
              name: 'ro-crate-metadata.json',
              mimeType: 'application/json',
              modifiedTime: `2026-11-03T10:00:0${remoteVersion}Z`,
              version: String(remoteVersion),
            },
          ],
        })
      }
      if (
        url.pathname.endsWith('/files/metadata-id') &&
        url.searchParams.get('alt') === 'media'
      ) {
        return new Response(
          JSON.stringify({
            '@graph': [
              {
                '@id': './',
                name: remoteVersion === 1 ? 'Old cached name' : 'Dataset',
                description: remoteVersion === 1 ? 'Original' : 'Drive edit',
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (url.pathname.endsWith('/files/metadata-id') && method === 'PATCH') {
        const body = init.body as ArrayBuffer
        uploadedMetadata = JSON.parse(
          new TextDecoder().decode(new Uint8Array(body)),
        ) as unknown
        ++remoteVersion
        return jsonResponse({
          id: 'metadata-id',
          name: 'ro-crate-metadata.json',
          mimeType: 'application/json',
          modifiedTime: `2026-11-03T10:00:0${remoteVersion}Z`,
          version: String(remoteVersion),
        })
      }
      throw new Error(`Unexpected Drive request: ${method} ${url}`)
    }) as typeof fetch

    const workspace = new URI(
      await server.getFolderWorkspaceUri({ id: ROOT_ID, name: 'Dataset' }),
    )
    const metadataUri = workspace.resolve('ro-crate-metadata.json').toString()
    await server.readFile(metadataUri)
    remoteVersion = 2

    const localContent = new TextEncoder().encode(JSON.stringify({
      '@graph': [
        { '@id': './', name: 'Local name', description: 'Original' },
      ],
    }))
    // The backend may have cached an older read than the crate displayed by
    // the editor. The editor snapshot is the actual three-way merge base.
    const editorBase = new TextEncoder().encode(JSON.stringify({
      '@graph': [
        { '@id': './', name: 'Dataset', description: 'Original' },
      ],
    }))
    const preview = await server.previewMetadataMerge(
      metadataUri,
      localContent,
      editorBase,
    )
    expect(preview).toMatchObject({
      status: 'merged',
      revision: 'metadata-id:version:2',
      localChangeCount: 1,
      remoteChangeCount: 1,
      metadataJson: `${JSON.stringify(expectedMerged, undefined, 2)}\n`,
    })
    if (preview.status !== 'merged') {
      throw new Error('Expected a merge preview.')
    }
    expect(uploadedMetadata).toBeUndefined()
    await expect(server.writeFile(
      metadataUri,
      new TextEncoder().encode(preview.metadataJson),
    )).resolves.toMatchObject({
      status: 'conflict',
      conflict: {
        reviewRequired: true,
        revision: 'metadata-id:version:2',
      },
    })
    expect(uploadedMetadata).toBeUndefined()
    await server.acceptMetadataMergePreview(metadataUri, preview.revision)
    await expect(server.getRemoteChange(metadataUri)).resolves.toMatchObject({
      revision: 'metadata-id:version:2',
    })

    remoteVersion = 3
    await expect(server.writeFile(
      metadataUri,
      new TextEncoder().encode(preview.metadataJson),
    )).resolves.toMatchObject({
      status: 'conflict',
      conflict: { previewOutdated: true, revision: 'metadata-id:version:3' },
    })
    expect(uploadedMetadata).toBeUndefined()
    const latestPreview = await server.previewMetadataMerge(
      metadataUri,
      new TextEncoder().encode(preview.metadataJson),
      editorBase,
    )
    expect(latestPreview).toMatchObject({
      status: 'merged',
      revision: 'metadata-id:version:3',
    })
    if (latestPreview.status !== 'merged') {
      throw new Error('Expected the latest merge preview.')
    }
    remoteVersion = 4
    await expect(
      server.acceptMetadataMergePreview(metadataUri, latestPreview.revision),
    ).rejects.toThrow('Google Drive changed again')
    const finalPreview = await server.previewMetadataMerge(
      metadataUri,
      new TextEncoder().encode(latestPreview.metadataJson),
      editorBase,
    )
    expect(finalPreview).toMatchObject({
      status: 'merged',
      revision: 'metadata-id:version:4',
    })
    if (finalPreview.status !== 'merged') {
      throw new Error('Expected the final merge preview.')
    }
    await server.acceptMetadataMergePreview(metadataUri, finalPreview.revision)

    const reviewedMetadata = {
      '@graph': [
        { '@id': './', name: 'Local name', description: 'Reviewed Drive edit' },
      ],
    }
    await expect(
      server.writeFile(
        metadataUri,
        new TextEncoder().encode(JSON.stringify(reviewedMetadata)),
      ),
    ).resolves.toEqual({ status: 'written' })
    expect(uploadedMetadata).toEqual(reviewedMetadata)
    await expect(server.getRemoteChange(metadataUri)).resolves.toBeUndefined()
  })

  test('reports malformed remote metadata instead of treating it as a normal merge conflict', async () => {
    const server = new GoogleDriveOAuthServerImpl()
    authorize(server)
    let remoteVersion = 1
    globalThis.fetch = jest.fn(async (input: string | URL | Request, init = {}) => {
      const url = new URL(String(input))
      const method = init.method ?? 'GET'
      if (url.pathname.endsWith(`/files/${ROOT_ID}`)) {
        return jsonResponse({ id: ROOT_ID, name: 'Dataset', mimeType: FOLDER })
      }
      if (url.pathname.endsWith('/files') && method === 'GET') {
        return jsonResponse({
          files: [
            {
              id: 'metadata-id',
              name: 'ro-crate-metadata.json',
              mimeType: 'application/json',
              modifiedTime: `2026-11-03T10:00:0${remoteVersion}Z`,
              version: String(remoteVersion),
            },
          ],
        })
      }
      if (
        url.pathname.endsWith('/files/metadata-id') &&
        url.searchParams.get('alt') === 'media'
      ) {
        const content =
          remoteVersion === 1
            ? '{"@graph":[{"@id":"./","name":"Dataset"}]}'
            : '{"@graph":[{"@id":"./","description":"line one\nline two"}]}'
        return new Response(content, { status: 200 })
      }
      throw new Error(`Unexpected Drive request: ${method} ${url}`)
    }) as typeof fetch

    const workspace = new URI(
      await server.getFolderWorkspaceUri({ id: ROOT_ID, name: 'Dataset' }),
    )
    const metadataUri = workspace.resolve('ro-crate-metadata.json').toString()
    await server.readFile(metadataUri)
    remoteVersion = 2

    await expect(
      server.writeFile(
        metadataUri,
        new TextEncoder().encode(
          '{"@graph":[{"@id":"./","name":"Local edit"}]}',
        ),
      ),
    ).resolves.toMatchObject({
      status: 'conflict',
      conflict: {
        name: 'ro-crate-metadata.json',
        invalidJsonSource: 'remote',
        invalidJsonMessage: expect.stringContaining('control character'),
      },
    })
  })

  test('does not regress the conflict baseline after a stale post-write read', () => {
    const server = new GoogleDriveOAuthServerImpl() as unknown as {
      knownFileContents: Map<string, Uint8Array>
      knownFileVersions: Map<string, string>
      rememberFileContent(
        file: { id: string; name: string; mimeType: string; version: string },
        resourceUri: string,
        content: Uint8Array,
      ): void
      hasRemoteConflict(
        file: { id: string; name: string; mimeType: string; version: string },
        resourceUri: string,
      ): boolean
    }
    const resourceUri =
      'gdrive://drive/1AbC/Dataset/ro-crate-metadata.json'
    const file = {
      id: 'metadata-id',
      name: 'ro-crate-metadata.json',
      mimeType: 'application/json',
      version: '12',
    }
    server.rememberFileContent(
      file,
      resourceUri,
      new TextEncoder().encode('{"version":12}'),
    )

    server.rememberFileContent(
      { ...file, version: '9' },
      resourceUri,
      new TextEncoder().encode('{"version":9}'),
    )

    expect(server.knownFileVersions.get(file.id)).toBe('version:12')
    expect(
      new TextDecoder().decode(server.knownFileContents.get(file.id)),
    ).toBe('{"version":12}')
    expect(
      server.hasRemoteConflict({ ...file, version: '9' }, resourceUri),
    ).toBe(false)
    expect(
      server.hasRemoteConflict({ ...file, version: '13' }, resourceUri),
    ).toBe(true)
  })
})
