// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { nls } from '@theia/core/lib/common'
import { Deferred } from '@theia/core/lib/common/promise-util'
import URI from '@theia/core/lib/common/uri'
import { createHash, randomBytes } from 'crypto'
import { createServer, IncomingMessage, Server, ServerResponse } from 'http'
import { inject, injectable } from 'inversify'
import { SecureStorageService } from 'rockit-common/lib/common/secure-storage-protocol'
import {
  GoogleDriveAuthorization,
  GoogleDriveConnectionStatus,
  GoogleDriveEntry,
  GoogleDriveFolder,
  RemoteMergePreview,
  GoogleDriveOAuthClient,
  GoogleDriveOAuthServer,
  GoogleDriveTreeEntry,
  GoogleDriveTreeRefresh,
  GoogleDriveWriteConflict,
  GoogleDriveWriteResult,
  GOOGLE_DRIVE_AUTHORIZATION_REQUIRED_MARKER,
  GOOGLE_DRIVE_OAUTH_CALLBACK_PATH,
  GOOGLE_DRIVE_PROVIDER_ID,
} from '../common/google-drive-oauth-protocol'
import { RemoteResourceIdentity } from '../common/remote-resource-identity'
import {
  mergeRemoteRoCrate,
  RemoteFieldResolution,
  RemoteMergeResult,
} from '../common/remote-ro-crate-merge'

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
const GOOGLE_DRIVE_API_URL = 'https://www.googleapis.com/drive/v3'
const GOOGLE_DRIVE_UPLOAD_API_URL = 'https://www.googleapis.com/upload/drive/v3'
const GOOGLE_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive'
const CALLBACK_PATH = GOOGLE_DRIVE_OAUTH_CALLBACK_PATH
const AUTH_TIMEOUT_MS = 5 * 60 * 1000
const KEYTAR_SERVICE = 'RocKIT.GoogleDrive'
const KEYTAR_ACCOUNT = 'oauth-tokens'
const CLIENT_SECRET_ENV = 'ROCKIT_GOOGLE_OAUTH_CLIENT_SECRET'
const BROWSER_CLIENT_SECRET_ENV = 'ROCKIT_GOOGLE_OAUTH_BROWSER_CLIENT_SECRET'
const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder'
const SHORTCUT_MIME_TYPE = 'application/vnd.google-apps.shortcut'
const GOOGLE_MIME_PREFIX = 'application/vnd.google-apps.'
const GOOGLE_DRIVE_SCHEME = 'gdrive'
const GOOGLE_DRIVE_AUTHORITY = 'drive'

interface GoogleTokenResponse {
  access_token: string
  expires_in: number
  refresh_token?: string
  scope?: string
  token_type: string
}

interface StoredGoogleTokens extends GoogleTokenResponse {
  scope: string
  clientId: string
  clientSecretEnv?: string
  obtainedAt: number
}

interface GoogleTokenErrorResponse {
  error?: string
  error_description?: string
}

class GoogleDriveAuthorizationExpiredError extends Error {}

interface PendingAuthorization {
  readonly ready: Deferred<void>
  readonly browser?: {
    clientId: string
    clientSecret: string
    clientSecretEnv: string
    codeVerifier: string
    redirectUri: string
    state: string
  }
}

export interface GoogleDriveBrowserCallbackResult {
  body: string
  contentType: string
  status: number
}

interface DriveFile {
  id: string
  name: string
  mimeType: string
  driveId?: string
  parents?: string[]
  size?: string
  createdTime?: string
  modifiedTime?: string
  version?: string
  trashed?: boolean
  capabilities?: { canDownload?: boolean }
}

interface DriveFileList {
  nextPageToken?: string
  files?: DriveFile[]
}

interface DriveChange {
  fileId: string
  removed?: boolean
  file?: DriveFile
}

interface DriveChangeList {
  changes?: DriveChange[]
  nextPageToken?: string
  newStartPageToken?: string
}

interface DriveStartPageToken {
  startPageToken?: string
}

interface DriveChangesSinceToken {
  changes: DriveChange[]
  newStartPageToken: string
}

interface GoogleDriveTreeScan {
  entries: GoogleDriveTreeEntry[]
  fileIds: Set<string>
  folderIds: Set<string>
  driveId?: string
}

interface GoogleDriveTreeSyncState {
  pageToken: string
  fileIds: Set<string>
  folderIds: Set<string>
  driveId?: string
}

interface ExportFormat {
  mimeType: string
  extension: string
}

interface GoogleDriveResourceLocation {
  rootId: string
  segments: string[]
}

const EXPORT_FORMATS: Record<string, ExportFormat> = {
  'application/vnd.google-apps.document': {
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    extension: '.docx',
  },
  'application/vnd.google-apps.spreadsheet': {
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    extension: '.xlsx',
  },
  'application/vnd.google-apps.presentation': {
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    extension: '.pptx',
  },
  'application/vnd.google-apps.drawing': {
    mimeType: 'application/pdf',
    extension: '.pdf',
  },
}

@injectable()
export class GoogleDriveOAuthServerImpl implements GoogleDriveOAuthServer {
  @inject(SecureStorageService)
  protected readonly secureStorage: SecureStorageService

  protected activeServer: Server | undefined
  protected activeTimeout: ReturnType<typeof setTimeout> | undefined
  protected activeRequestId: string | undefined
  protected client: GoogleDriveOAuthClient | undefined
  protected readonly pendingAuthorizations = new Map<string, PendingAuthorization>()
  protected readonly knownFileVersions = new Map<string, string>()
  protected readonly knownResourceFileIds = new Map<string, string>()
  protected readonly knownFileContents = new Map<string, Uint8Array>()
  protected readonly pendingPreviewVersions = new Map<string, string>()
  protected readonly previewedFileVersions = new Map<string, string>()
  protected readonly treeSyncStates = new Map<string, GoogleDriveTreeSyncState>()

  setClient(client: GoogleDriveOAuthClient | undefined): void {
    this.client = client
  }

  async startAuthorization(
    clientId: string,
    forceAccountSelection = false,
    browserRedirectUri?: string,
  ): Promise<GoogleDriveAuthorization> {
    this.cancelActiveAuthorization()

    const clientSecretEnv = browserRedirectUri
      ? BROWSER_CLIENT_SECRET_ENV
      : CLIENT_SECRET_ENV
    const clientSecret = process.env[clientSecretEnv]?.trim()
    if (!clientSecret) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveClientSecretMissing',
          '{0} is not configured.',
          clientSecretEnv,
        ),
      )
    }

    const requestId = this.randomBase64Url(18)
    const ready = new Deferred<void>()
    void ready.promise.catch(() => undefined)
    const state = this.randomBase64Url(32)
    const codeVerifier = this.randomBase64Url(64)
    const codeChallenge = this.base64Url(
      createHash('sha256').update(codeVerifier).digest(),
    )

    let redirectUri: string
    if (browserRedirectUri) {
      redirectUri = this.validateBrowserRedirectUri(browserRedirectUri)
      this.pendingAuthorizations.set(requestId, {
        ready,
        browser: {
          clientId,
          clientSecret,
          clientSecretEnv,
          codeVerifier,
          redirectUri,
          state,
        },
      })
    } else {
      this.pendingAuthorizations.set(requestId, { ready })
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
        this.pendingAuthorizations.delete(requestId)
        throw error
      }
      this.activeServer = server
      redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`
    }
    this.activeRequestId = requestId
    this.activeTimeout = setTimeout(() => {
      this.rejectAuthorization(
        requestId,
        new Error(
          nls.localize(
            'rockit/remoteStorage/googleDriveAuthorizationTimeout',
            'Google Drive authorization timed out.',
          ),
        ),
      )
      this.closeActiveServer()
    }, AUTH_TIMEOUT_MS)

    const authorizationUrl = new URL(GOOGLE_AUTH_URL)
    authorizationUrl.searchParams.set('client_id', clientId)
    authorizationUrl.searchParams.set('redirect_uri', redirectUri)
    authorizationUrl.searchParams.set('response_type', 'code')
    authorizationUrl.searchParams.set('scope', GOOGLE_DRIVE_SCOPE)
    authorizationUrl.searchParams.set('access_type', 'offline')
    authorizationUrl.searchParams.set(
      'prompt',
      forceAccountSelection ? 'consent select_account' : 'consent',
    )
    authorizationUrl.searchParams.set('state', state)
    authorizationUrl.searchParams.set('code_challenge', codeChallenge)
    authorizationUrl.searchParams.set('code_challenge_method', 'S256')

    return { authorizationUrl: authorizationUrl.toString(), requestId }
  }

  async waitForAuthorization(requestId: string): Promise<void> {
    const pendingAuthorization = this.pendingAuthorizations.get(requestId)
    if (!pendingAuthorization) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveAuthorizationUnavailable',
          'The Google Drive authorization request is no longer available.',
        ),
      )
    }
    try {
      return await pendingAuthorization.ready.promise
    } finally {
      this.pendingAuthorizations.delete(requestId)
    }
  }

  async cancelAuthorization(requestId: string): Promise<void> {
    const authorization = this.pendingAuthorizations.get(requestId)
    if (authorization?.ready.state === 'unresolved') {
      authorization.ready.reject(
        new Error(
          nls.localize(
            'rockit/remoteStorage/googleDriveAuthorizationCancelled',
            'Google Drive authorization was cancelled.',
          ),
        ),
      )
    }
    this.pendingAuthorizations.delete(requestId)
    if (this.activeRequestId === requestId) {
      this.closeActiveServer()
    }
  }

  async disconnect(): Promise<void> {
    this.cancelActiveAuthorization()
    this.pendingAuthorizations.clear()
    this.knownFileVersions.clear()
    this.knownResourceFileIds.clear()
    this.knownFileContents.clear()
    this.previewedFileVersions.clear()
    this.pendingPreviewVersions.clear()
    this.treeSyncStates.clear()
    await this.secureStorage.deletePassword(KEYTAR_SERVICE, KEYTAR_ACCOUNT)
  }

  async completeBrowserAuthorization(
    state: string | undefined,
    code: string | undefined,
    oauthError: string | undefined,
  ): Promise<GoogleDriveBrowserCallbackResult> {
    const match = [...this.pendingAuthorizations.entries()].find(
      ([, authorization]) => authorization.browser?.state === state,
    )
    const requestId = match?.[0]
    const authorization = match?.[1]
    const browser = authorization?.browser
    if (!requestId || !authorization || !browser) {
      return this.browserCallbackError(
        400,
        nls.localize(
          'rockit/remoteStorage/googleDriveAuthorizationStateMismatch',
          'Google Drive authorization state did not match.',
        ),
      )
    }
    if (oauthError) {
      const message = nls.localize(
        'rockit/remoteStorage/googleDriveAuthorizationFailedDetail',
        'Google Drive authorization failed: {0}',
        oauthError,
      )
      this.rejectAuthorization(requestId, new Error(message))
      this.closeActiveServer()
      return this.browserCallbackError(400, message)
    }
    if (!code) {
      const message = nls.localize(
        'rockit/remoteStorage/googleDriveAuthorizationCodeMissing',
        'Google Drive did not return an authorization code.',
      )
      this.rejectAuthorization(requestId, new Error(message))
      this.closeActiveServer()
      return this.browserCallbackError(400, message)
    }

    try {
      const tokens = await this.exchangeCode(
        browser.clientId,
        browser.clientSecret,
        code,
        browser.codeVerifier,
        browser.redirectUri,
      )
      await this.storeAuthorizationTokens(
        browser.clientId,
        browser.clientSecretEnv,
        tokens,
      )
      authorization.ready.resolve()
      void this.client?.authorizationReady(requestId).catch((error) => {
        console.warn('Could not focus RocKIT after Google Drive authorization:', error)
      })
      this.closeActiveServer()
      return {
        body: this.browserSuccessPage(),
        contentType: 'text/html; charset=utf-8',
        status: 200,
      }
    } catch (error) {
      console.error('Google Drive browser authorization failed:', error)
      this.rejectAuthorization(requestId, error)
      this.closeActiveServer()
      return this.browserCallbackError(
        500,
        nls.localize(
          'rockit/remoteStorage/googleDriveConnectionFailed',
          'RocKIT could not finish connecting to Google Drive.',
        ),
      )
    }
  }

  async getConnectionStatus(): Promise<GoogleDriveConnectionStatus> {
    const stored = await this.readStoredTokens()
    if (!stored) {
      return { state: 'disconnected' }
    }
    if (!this.hasRequiredDriveScope(stored.scope)) {
      return { state: 'expired' }
    }

    const expiresAt = stored.obtainedAt + stored.expires_in * 1000
    if (Date.now() < expiresAt - 60_000) {
      return { state: 'connected' }
    }
    if (!stored.refresh_token) {
      return { state: 'expired' }
    }

    try {
      await this.getAccessToken()
      return { state: 'connected' }
    } catch (error) {
      if (error instanceof GoogleDriveAuthorizationExpiredError) {
        return { state: 'expired' }
      }
      return {
        state: 'error',
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async listFolders(parentId: string): Promise<GoogleDriveFolder[]> {
    const accessToken = await this.getAccessToken()
    const children = await this.listChildren(accessToken, parentId)
    return children
      .filter((item) => item.mimeType === FOLDER_MIME_TYPE)
      .map(({ id, name }) => ({ id, name }))
      .sort((left, right) => left.name.localeCompare(right.name))
  }

  async getFolderWorkspaceUri(folder: GoogleDriveFolder): Promise<string> {
    if (!folder.id.trim() || !folder.name.trim()) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveInvalidFolder',
          'Google Drive returned an invalid folder.',
        ),
      )
    }
    const safeName = this.virtualName(folder.name)
    return `${GOOGLE_DRIVE_SCHEME}://${GOOGLE_DRIVE_AUTHORITY}/${encodeURIComponent(folder.id)}/${encodeURIComponent(safeName)}`
  }

  async stat(resourceUri: string): Promise<GoogleDriveEntry> {
    const accessToken = await this.getAccessToken()
    return this.toEntry(await this.resolveResource(accessToken, new URI(resourceUri)))
  }

  async readDirectory(resourceUri: string): Promise<GoogleDriveEntry[]> {
    const accessToken = await this.getAccessToken()
    const folder = await this.resolveResource(accessToken, new URI(resourceUri))
    if (folder.mimeType !== FOLDER_MIME_TYPE) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveNotFolder',
          '{0} is not a Google Drive folder.',
          folder.name,
        ),
      )
    }
    const children = await this.listChildren(accessToken, folder.id)
    return children
      .filter((item) => this.isSupportedEntry(item))
      .map((item) => this.toEntry(item))
      .sort((left, right) => left.name.localeCompare(right.name))
  }

  async scanTree(resourceUri: string): Promise<GoogleDriveTreeEntry[]> {
    const accessToken = await this.getAccessToken()
    return (await this.scanTreeWithAccessToken(accessToken, resourceUri)).entries
  }

  async getResourceIdentity(resourceUri: string): Promise<RemoteResourceIdentity> {
    const accessToken = await this.getAccessToken()
    const resource = new URI(resourceUri)
    const location = this.parseResource(resource)
    const file = await this.resolveResource(accessToken, resource)
    return this.toRemoteResourceIdentity(
      location.rootId,
      file,
      location.segments.join('/'),
    )
  }

  async refreshTree(
    resourceUri: string,
    forceFullScan = false,
  ): Promise<GoogleDriveTreeRefresh> {
    const accessToken = await this.getAccessToken()
    const currentState = this.treeSyncStates.get(resourceUri)
    if (forceFullScan || !currentState) {
      const root = await this.resolveResource(accessToken, new URI(resourceUri))
      const pageToken = await this.getStartPageToken(accessToken, root.driveId)
      const scan = await this.scanTreeFromRoot(accessToken, root)
      this.treeSyncStates.set(resourceUri, this.toTreeSyncState(scan, pageToken))
      return { entries: scan.entries }
    }

    const changePage = await this.listChanges(
      accessToken,
      currentState.pageToken,
      currentState.driveId,
    )
    const relevant = changePage.changes.some((change) =>
      this.isTreeChangeRelevant(change, currentState),
    )
    if (!relevant) {
      currentState.pageToken = changePage.newStartPageToken
      return {}
    }

    const scan = await this.scanTreeWithAccessToken(accessToken, resourceUri)
    this.treeSyncStates.set(
      resourceUri,
      this.toTreeSyncState(scan, changePage.newStartPageToken),
    )
    return { entries: scan.entries }
  }

  protected async scanTreeWithAccessToken(
    accessToken: string,
    resourceUri: string,
  ): Promise<GoogleDriveTreeScan> {
    const root = await this.resolveResource(accessToken, new URI(resourceUri))
    return this.scanTreeFromRoot(accessToken, root)
  }

  protected async scanTreeFromRoot(
    accessToken: string,
    root: DriveFile,
  ): Promise<GoogleDriveTreeScan> {
    if (root.mimeType !== FOLDER_MIME_TYPE) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveNotFolder',
          '{0} is not a Google Drive folder.',
          root.name,
        ),
      )
    }

    const entries: GoogleDriveTreeEntry[] = []
    const fileIds = new Set<string>([root.id])
    const folderIds = new Set<string>([root.id])
    const pending: Array<{ folder: DriveFile; path: string }> = [
      { folder: root, path: '' },
    ]
    while (pending.length > 0) {
      const current = pending.shift()
      if (!current) {
        break
      }
      const children = await this.listChildren(accessToken, current.folder.id)
      for (const child of children) {
        if (!this.isSupportedEntry(child)) {
          continue
        }
        const entry = this.toEntry(child)
        const path = current.path ? `${current.path}/${entry.name}` : entry.name
        entries.push({
          ...entry,
          identity: this.toRemoteResourceIdentity(root.id, child, path, entry),
        })
        fileIds.add(child.id)
        if (child.mimeType === FOLDER_MIME_TYPE) {
          folderIds.add(child.id)
          pending.push({ folder: child, path })
        }
      }
    }
    entries.sort((left, right) =>
      left.identity.path.localeCompare(right.identity.path),
    )
    return { entries, fileIds, folderIds, driveId: root.driveId }
  }

  async readFile(resourceUri: string): Promise<Uint8Array> {
    const accessToken = await this.getAccessToken()
    const file = await this.resolveResource(accessToken, new URI(resourceUri))
    if (file.mimeType === FOLDER_MIME_TYPE) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveIsFolder',
          '{0} is a Google Drive folder.',
          file.name,
        ),
      )
    }
    const content = await this.readFileContent(accessToken, file)
    if (this.rememberFileVersion(file, resourceUri)) {
      this.knownFileContents.set(file.id, content.slice())
    }
    return content
  }

  async getRemoteChange(
    resourceUri: string,
  ): Promise<GoogleDriveWriteConflict | undefined> {
    if (!this.knownResourceFileIds.has(resourceUri)) {
      return undefined
    }
    const accessToken = await this.getAccessToken()
    const file = await this.resolveResource(accessToken, new URI(resourceUri))
    if (!this.hasRemoteConflict(file, resourceUri)) {
      return undefined
    }
    return {
      name: file.name,
      modifiedTime: file.modifiedTime,
      revision: this.fileRevision(file),
    }
  }

  async previewMetadataMerge(
    resourceUri: string,
    localContent: Uint8Array,
    baseContent?: Uint8Array,
    resolutions: Readonly<Record<string, RemoteFieldResolution>> = {},
  ): Promise<RemoteMergePreview> {
    const accessToken = await this.getAccessToken()
    const file = await this.resolveResource(accessToken, new URI(resourceUri))
    this.previewedFileVersions.delete(file.id)
    this.pendingPreviewVersions.delete(file.id)
    if (!baseContent && !this.hasRemoteConflict(file, resourceUri)) {
      return { status: 'current' }
    }
    // Read Drive without advancing the backend baseline. A later save is
    // allowed only against the exact revision shown in this preview.
    const merged = await this.tryMergeMetadataConflict(
      accessToken,
      file,
      resourceUri,
      localContent,
      baseContent,
      resolutions,
    )
    if (merged?.status === 'merged') {
      this.pendingPreviewVersions.set(file.id, this.fileRevision(file))
      return {
        status: 'merged',
        metadataJson: `${JSON.stringify(merged.value, undefined, 2)}\n`,
        revision: this.fileRevision(file),
        localChangeCount: merged.localChangeCount,
        remoteChangeCount: merged.remoteChangeCount,
        changes: merged.changes,
      }
    }
    if (merged?.status === 'conflict') {
      const revision = this.fileRevision(file)
      this.pendingPreviewVersions.set(file.id, revision)
      return {
        status: 'conflict',
        revision,
        localChangeCount: merged.localChangeCount,
        remoteChangeCount: merged.remoteChangeCount,
        changes: merged.changes,
        conflict: {
          name: file.name,
          modifiedTime: file.modifiedTime,
          revision,
          conflictingPaths: merged.conflictingPaths,
        },
      }
    }
    return {
      status: 'conflict',
      conflict: {
        name: file.name,
        modifiedTime: file.modifiedTime,
        revision: this.fileRevision(file),
        invalidJsonSource: merged?.status === 'invalid-json'
          ? merged.source
          : undefined,
        invalidJsonMessage: merged?.status === 'invalid-json'
          ? merged.message
          : undefined,
      },
    }
  }

  async acceptMetadataMergePreview(
    resourceUri: string,
    revision: string,
  ): Promise<void> {
    const fileId = this.knownResourceFileIds.get(resourceUri)
    if (!fileId || this.pendingPreviewVersions.get(fileId) !== revision) {
      throw new Error('The Google Drive merge preview is no longer current.')
    }
    const accessToken = await this.getAccessToken()
    const file = await this.resolveResource(accessToken, new URI(resourceUri))
    if (file.id !== fileId || this.fileRevision(file) !== revision) {
      this.pendingPreviewVersions.delete(fileId)
      throw new Error('Google Drive changed again. Refresh and review the newer changes.')
    }
    this.pendingPreviewVersions.delete(fileId)
    this.previewedFileVersions.set(fileId, revision)
  }

  async cancelMetadataMergePreview(
    resourceUri: string,
    revision: string,
  ): Promise<void> {
    const fileId = this.knownResourceFileIds.get(resourceUri)
    if (fileId) {
      if (this.previewedFileVersions.get(fileId) === revision) {
        this.previewedFileVersions.delete(fileId)
      }
      if (this.pendingPreviewVersions.get(fileId) === revision) {
        this.pendingPreviewVersions.delete(fileId)
      }
    }
  }

  async createDirectory(resourceUri: string): Promise<void> {
    const accessToken = await this.getAccessToken()
    const { parent, name } = await this.resolveParent(accessToken, new URI(resourceUri))
    const matches = await this.findChildrenByVirtualName(accessToken, parent.id, name)
    if (matches.length > 0) {
      if (matches.length === 1 && matches[0].mimeType === FOLDER_MIME_TYPE) {
        return
      }
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveItemExists',
          'A Google Drive item named “{0}” already exists.',
          name,
        ),
      )
    }
    const url = new URL(`${GOOGLE_DRIVE_API_URL}/files`)
    url.searchParams.set('supportsAllDrives', 'true')
    const response = await fetch(url.toString(), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name,
        parents: [parent.id],
        mimeType: FOLDER_MIME_TYPE,
      }),
    })
    if (!response.ok) {
      throw new Error(
        await this.responseError(
          response,
          nls.localize(
            'rockit/remoteStorage/googleDriveCreateFolderFailed',
            'Could not create Google Drive folder',
          ),
        ),
      )
    }
  }

  async writeFile(
    resourceUri: string,
    content: Uint8Array,
    overwriteRemoteChanges = false,
  ): Promise<GoogleDriveWriteResult> {
    const accessToken = await this.getAccessToken()
    const { parent, name } = await this.resolveParent(accessToken, new URI(resourceUri))
    const matches = await this.findChildrenByVirtualName(accessToken, parent.id, name)
    if (matches.length > 1) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveDuplicateItems',
          'Google Drive contains multiple items named “{0}” in the same folder.',
          name,
        ),
      )
    }
    if (matches.length === 1) {
      if (matches[0].mimeType === FOLDER_MIME_TYPE) {
        throw new Error(
          nls.localize(
            'rockit/remoteStorage/googleDriveWriteFolder',
            'Cannot write file because “{0}” is a folder.',
            name,
          ),
        )
      }
      const pendingPreviewVersion = this.pendingPreviewVersions.get(matches[0].id)
      if (
        !overwriteRemoteChanges &&
        pendingPreviewVersion &&
        pendingPreviewVersion !== this.fileRevision(matches[0])
      ) {
        return {
          status: 'conflict',
          conflict: {
            name,
            modifiedTime: matches[0].modifiedTime,
            revision: this.fileRevision(matches[0]),
            previewOutdated: true,
          },
        }
      }
      if (!overwriteRemoteChanges && pendingPreviewVersion) {
        // A field-level review is open, but the user has not applied its
        // combined result to the editor yet. Do not let an ordinary Save
        // bypass that explicit approval step.
        return {
          status: 'conflict',
          conflict: {
            name,
            modifiedTime: matches[0].modifiedTime,
            revision: this.fileRevision(matches[0]),
            reviewRequired: true,
          },
        }
      }
      const previewedVersion = this.previewedFileVersions.get(matches[0].id)
      if (
        !overwriteRemoteChanges &&
        previewedVersion &&
        previewedVersion !== this.fileRevision(matches[0])
      ) {
        return {
          status: 'conflict',
          conflict: {
            name,
            modifiedTime: matches[0].modifiedTime,
            revision: this.fileRevision(matches[0]),
            previewOutdated: true,
          },
        }
      }
      if (!overwriteRemoteChanges && previewedVersion) {
        // The editor has already shown the combined crate at this exact
        // revision. Save what the user reviewed (including further edits).
        const updated = await this.updateFileContent(
          accessToken,
          matches[0].id,
          name,
          content,
        )
        this.rememberFileContent(updated, resourceUri, content)
        return { status: 'written' }
      }
      if (
        !overwriteRemoteChanges &&
        this.hasRemoteConflict(matches[0], resourceUri)
      ) {
        const merged = await this.tryMergeMetadataConflict(
          accessToken,
          matches[0],
          resourceUri,
          content,
        )
        if (merged?.status === 'merged') {
          const metadataJson = `${JSON.stringify(merged.value, undefined, 2)}\n`
          const mergedContent = new TextEncoder().encode(metadataJson)
          const updated = await this.updateFileContent(
            accessToken,
            matches[0].id,
            name,
            mergedContent,
          )
          this.rememberFileContent(updated, resourceUri, mergedContent)
          return {
            status: 'merged',
            localChangeCount: merged.localChangeCount,
            remoteChangeCount: merged.remoteChangeCount,
            metadataJson,
          }
        }
        return {
          status: 'conflict',
          conflict: {
            name,
            modifiedTime: matches[0].modifiedTime,
            revision: this.fileRevision(matches[0]),
            conflictingPaths:
              merged?.status === 'conflict'
                ? merged.conflictingPaths
                : undefined,
            invalidJsonSource:
              merged?.status === 'invalid-json' ? merged.source : undefined,
            invalidJsonMessage:
              merged?.status === 'invalid-json' ? merged.message : undefined,
          },
        }
      }
      const updated = await this.updateFileContent(
        accessToken,
        matches[0].id,
        name,
        content,
      )
      this.rememberFileContent(updated, resourceUri, content)
      return { status: 'written' }
    }
    const created = await this.createFileContent(
      accessToken,
      parent.id,
      name,
      content,
    )
    this.rememberFileContent(created, resourceUri, content)
    return { status: 'written' }
  }

  async rename(
    sourceUri: string,
    targetUri: string,
    overwrite = false,
  ): Promise<void> {
    if (sourceUri === targetUri) {
      return
    }

    const sourceResource = new URI(sourceUri)
    const targetResource = new URI(targetUri)
    const sourceLocation = this.parseResource(sourceResource)
    const targetLocation = this.parseResource(targetResource)
    if (sourceLocation.rootId !== targetLocation.rootId) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveCrossWorkspaceMove',
          'Google Drive items cannot be moved between different connected workspaces.',
        ),
      )
    }
    if (
      sourceLocation.segments.length === 0 ||
      targetLocation.segments.length === 0
    ) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveRootImmutable',
          'The Google Drive workspace root cannot be modified.',
        ),
      )
    }

    const accessToken = await this.getAccessToken()
    const sourceParentAndName = await this.resolveParent(
      accessToken,
      sourceResource,
    )
    const sourceMatches = await this.findChildrenByVirtualName(
      accessToken,
      sourceParentAndName.parent.id,
      sourceParentAndName.name,
    )
    if (sourceMatches.length === 0) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveItemNotFound',
          'Google Drive item not found: {0}',
          sourceParentAndName.name,
        ),
      )
    }
    if (sourceMatches.length > 1) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveDuplicateItems',
          'Google Drive contains multiple items named “{0}” in the same folder.',
          sourceParentAndName.name,
        ),
      )
    }
    const source = sourceMatches[0]
    if (
      source.mimeType === FOLDER_MIME_TYPE &&
      this.isWithinPath(
        sourceLocation.segments,
        targetLocation.segments.slice(0, -1),
      )
    ) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveMoveIntoSelf',
          'A Google Drive folder cannot be moved inside itself.',
        ),
      )
    }

    const targetParentAndName = await this.resolveParent(
      accessToken,
      targetResource,
    )
    const targetMatches = await this.findChildrenByVirtualName(
      accessToken,
      targetParentAndName.parent.id,
      targetParentAndName.name,
    )
    if (targetMatches.length > 1) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveDuplicateItems',
          'Google Drive contains multiple items named “{0}” in the same folder.',
          targetParentAndName.name,
        ),
      )
    }
    const existingTarget = targetMatches[0]
    if (existingTarget && existingTarget.id !== source.id) {
      if (!overwrite) {
        throw new Error(
          nls.localize(
            'rockit/remoteStorage/googleDriveItemExists',
            'A Google Drive item named “{0}” already exists.',
            targetParentAndName.name,
          ),
        )
      }
      await this.deleteFile(accessToken, existingTarget.id)
    }

    const url = new URL(
      `${GOOGLE_DRIVE_API_URL}/files/${encodeURIComponent(source.id)}`,
    )
    const parentChanged =
      sourceParentAndName.parent.id !== targetParentAndName.parent.id
    if (parentChanged) {
      url.searchParams.set('addParents', targetParentAndName.parent.id)
      url.searchParams.set('removeParents', sourceParentAndName.parent.id)
    }
    url.searchParams.set('supportsAllDrives', 'true')
    url.searchParams.set(
      'fields',
      'id,name,mimeType,size,createdTime,modifiedTime,version,capabilities(canDownload)',
    )
    const response = await fetch(url.toString(), {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: this.driveName(targetParentAndName.name, source),
      }),
    })
    if (!response.ok) {
      throw new Error(
        await this.responseError(
          response,
          nls.localize(
            'rockit/remoteStorage/googleDriveMoveFailed',
            'Could not rename or move the Google Drive item',
          ),
        ),
      )
    }
    const updated = (await response.json()) as DriveFile
    this.knownResourceFileIds.delete(sourceUri)
    this.rememberFileVersion(updated, targetUri)
  }

  async delete(resourceUri: string): Promise<void> {
    const accessToken = await this.getAccessToken()
    const file = await this.resolveResource(accessToken, new URI(resourceUri))
    await this.deleteFile(accessToken, file.id)
    this.knownResourceFileIds.delete(resourceUri)
    this.knownFileVersions.delete(file.id)
    this.knownFileContents.delete(file.id)
  }

  protected async deleteFile(accessToken: string, fileId: string): Promise<void> {
    const url = new URL(`${GOOGLE_DRIVE_API_URL}/files/${encodeURIComponent(fileId)}`)
    url.searchParams.set('supportsAllDrives', 'true')
    const response = await fetch(url.toString(), {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    if (!response.ok && response.status !== 404) {
      throw new Error(
        await this.responseError(
          response,
          nls.localize(
            'rockit/remoteStorage/googleDriveDeleteFailed',
            'Google Drive delete failed',
          ),
        ),
      )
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
      this.respond(
        response,
        404,
        nls.localize('rockit/remoteStorage/googleDriveCallbackNotFound', 'Not found'),
      )
      return
    }

    if (requestUrl.searchParams.get('state') !== expectedState) {
      const message = nls.localize(
        'rockit/remoteStorage/googleDriveAuthorizationStateMismatch',
        'Google Drive authorization state did not match.',
      )
      this.respond(response, 400, message)
      this.rejectAuthorization(requestId, new Error(message))
      this.closeActiveServer()
      return
    }

    const error = requestUrl.searchParams.get('error')
    if (error) {
      const message = nls.localize(
        'rockit/remoteStorage/googleDriveAuthorizationFailedDetail',
        'Google Drive authorization failed: {0}',
        error,
      )
      this.respond(response, 400, message)
      this.rejectAuthorization(requestId, new Error(message))
      this.closeActiveServer()
      return
    }

    const code = requestUrl.searchParams.get('code')
    if (!code) {
      const message = nls.localize(
        'rockit/remoteStorage/googleDriveAuthorizationCodeMissing',
        'Google Drive did not return an authorization code.',
      )
      this.respond(response, 400, message)
      this.rejectAuthorization(requestId, new Error(message))
      this.closeActiveServer()
      return
    }

    const address = this.activeServer?.address()
    if (!address || typeof address === 'string') {
      const message = nls.localize(
        'rockit/remoteStorage/googleDriveCallbackUnavailable',
        'The Google Drive callback server is unavailable.',
      )
      this.respond(response, 500, message)
      this.rejectAuthorization(requestId, new Error(message))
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
      await this.storeAuthorizationTokens(clientId, CLIENT_SECRET_ENV, tokens)
      const authorization = this.pendingAuthorizations.get(requestId)
      if (!authorization) {
        throw new Error(
          nls.localize(
            'rockit/remoteStorage/googleDriveAuthorizationUnavailable',
            'The Google Drive authorization request is no longer available.',
          ),
        )
      }
      authorization.ready.resolve()
      void this.client?.authorizationReady(requestId).catch((error) => {
        console.warn('Could not focus RocKIT after Google Drive authorization:', error)
      })
      this.respondSuccess(response)
      this.closeActiveServer()
    } catch (exchangeError) {
      console.error('Google Drive authorization failed:', exchangeError)
      if (!response.headersSent) {
        this.respond(
          response,
          500,
          nls.localize(
            'rockit/remoteStorage/googleDriveConnectionFailed',
            'RocKIT could not finish connecting to Google Drive.',
          ),
        )
      }
      this.rejectAuthorization(requestId, exchangeError)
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
        nls.localize(
          'rockit/remoteStorage/googleDriveTokenEndpointFailed',
          'Google token endpoint returned HTTP {0}{1}.',
          response.status,
          detail ? `: ${detail}` : '',
        ),
      )
    }
    return (await response.json()) as GoogleTokenResponse
  }

  protected async storeAuthorizationTokens(
    clientId: string,
    clientSecretEnv: string,
    tokens: GoogleTokenResponse,
  ): Promise<void> {
    const previousTokens = await this.readStoredTokens()
    const storedTokens: StoredGoogleTokens = {
      ...tokens,
      scope: tokens.scope || GOOGLE_DRIVE_SCOPE,
      refresh_token:
        tokens.refresh_token ||
        (previousTokens?.clientId === clientId
          ? previousTokens.refresh_token
          : undefined),
      clientId,
      clientSecretEnv,
      obtainedAt: Date.now(),
    }
    await this.secureStorage.setPassword(
      KEYTAR_SERVICE,
      KEYTAR_ACCOUNT,
      JSON.stringify(storedTokens),
    )
  }

  protected async getAccessToken(): Promise<string> {
    const stored = await this.readStoredTokens()
    if (!stored) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveReconnect',
          'Connect Google Drive again to continue.',
        ),
      )
    }
    if (!this.hasRequiredDriveScope(stored.scope)) {
      throw new GoogleDriveAuthorizationExpiredError(
        `${GOOGLE_DRIVE_AUTHORIZATION_REQUIRED_MARKER}: ${nls.localize(
          'rockit/remoteStorage/googleDriveWriteAuthorizationRequired',
          'Google Drive authorization must be updated to allow saving. Reconnect Google Drive and approve the requested access.',
        )}`,
      )
    }
    const expiresAt = stored.obtainedAt + stored.expires_in * 1000
    if (Date.now() < expiresAt - 60_000) {
      return stored.access_token
    }
    if (!stored.refresh_token) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveAuthorizationExpired',
          'Google Drive authorization expired. Connect again to continue.',
        ),
      )
    }

    const clientSecretEnv = stored.clientSecretEnv || CLIENT_SECRET_ENV
    const clientSecret = process.env[clientSecretEnv]?.trim()
    if (!clientSecret) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveClientSecretMissing',
          '{0} is not configured.',
          clientSecretEnv,
        ),
      )
    }
    const response = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: stored.clientId,
        client_secret: clientSecret,
        refresh_token: stored.refresh_token,
        grant_type: 'refresh_token',
      }),
    })
    if (!response.ok) {
      const detail = await this.responseError(
        response,
        nls.localize(
          'rockit/remoteStorage/googleDriveTokenRefreshFailed',
          'Google token refresh failed',
        ),
      )
      if (response.status === 400 && detail.includes('invalid_grant')) {
        throw new GoogleDriveAuthorizationExpiredError(detail)
      }
      throw new Error(detail)
    }
    const refreshed = (await response.json()) as Partial<GoogleTokenResponse>
    if (!refreshed.access_token || !refreshed.expires_in) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveTokenRefreshIncomplete',
          'Google token refresh returned an incomplete response.',
        ),
      )
    }
    const next: StoredGoogleTokens = {
      ...stored,
      ...refreshed,
      access_token: refreshed.access_token,
      expires_in: refreshed.expires_in,
      refresh_token: refreshed.refresh_token || stored.refresh_token,
      obtainedAt: Date.now(),
    }
    await this.secureStorage.setPassword(
      KEYTAR_SERVICE,
      KEYTAR_ACCOUNT,
      JSON.stringify(next),
    )
    return next.access_token
  }

  protected hasRequiredDriveScope(scope: string | undefined): boolean {
    return (scope ?? '')
      .split(/\s+/)
      .some(
        (value) =>
          value === 'drive' ||
          value === 'https://www.googleapis.com/auth/drive',
      )
  }

  protected async readStoredTokens(): Promise<StoredGoogleTokens | undefined> {
    const serialized = await this.secureStorage.getPassword(
      KEYTAR_SERVICE,
      KEYTAR_ACCOUNT,
    )
    if (!serialized) {
      return undefined
    }
    try {
      const tokens = JSON.parse(serialized) as Partial<StoredGoogleTokens>
      if (
        typeof tokens.access_token !== 'string' ||
        typeof tokens.expires_in !== 'number' ||
        typeof tokens.clientId !== 'string' ||
        typeof tokens.obtainedAt !== 'number'
      ) {
        return undefined
      }
      return tokens as StoredGoogleTokens
    } catch {
      return undefined
    }
  }

  protected async resolveResource(
    accessToken: string,
    resource: URI,
  ): Promise<DriveFile> {
    const location = this.parseResource(resource)
    return this.resolveSegments(accessToken, location.rootId, location.segments)
  }

  protected async resolveSegments(
    accessToken: string,
    rootId: string,
    segments: string[],
  ): Promise<DriveFile> {
    let current = await this.getFile(accessToken, rootId)
    for (const segment of segments) {
      if (current.mimeType !== FOLDER_MIME_TYPE) {
        throw new Error(
          nls.localize(
            'rockit/remoteStorage/googleDrivePathNotFolder',
            '{0} is not a folder.',
            current.name,
          ),
        )
      }
      const matches = await this.findChildrenByVirtualName(
        accessToken,
        current.id,
        segment,
      )
      if (matches.length === 0) {
        throw new Error(
          nls.localize(
            'rockit/remoteStorage/googleDriveItemNotFound',
            'Google Drive item not found: {0}',
            segment,
          ),
        )
      }
      if (matches.length > 1) {
        throw new Error(
          nls.localize(
            'rockit/remoteStorage/googleDriveDuplicateItems',
            'Google Drive contains multiple items named “{0}” in the same folder.',
            segment,
          ),
        )
      }
      current = matches[0]
    }
    return current
  }

  protected async resolveParent(
    accessToken: string,
    resource: URI,
  ): Promise<{ parent: DriveFile; name: string }> {
    const location = this.parseResource(resource)
    const name = location.segments[location.segments.length - 1]
    if (!name) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveRootImmutable',
          'The Google Drive workspace root cannot be modified.',
        ),
      )
    }
    const parent = await this.resolveSegments(
      accessToken,
      location.rootId,
      location.segments.slice(0, -1),
    )
    if (parent.mimeType !== FOLDER_MIME_TYPE) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveNotFolder',
          '{0} is not a Google Drive folder.',
          parent.name,
        ),
      )
    }
    return { parent, name }
  }

  protected parseResource(resource: URI): GoogleDriveResourceLocation {
    const pathSegments = resource.path.toString().split('/').filter(Boolean)
    if (
      resource.scheme !== GOOGLE_DRIVE_SCHEME ||
      resource.authority !== GOOGLE_DRIVE_AUTHORITY ||
      pathSegments.length < 2
    ) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveInvalidUri',
          'Invalid Google Drive URI: {0}',
          resource.toString(),
        ),
      )
    }
    return {
      rootId: pathSegments[0],
      // The second path segment is the display name of the mounted root.
      segments: pathSegments.slice(2),
    }
  }

  protected async findChildrenByVirtualName(
    accessToken: string,
    parentId: string,
    name: string,
  ): Promise<DriveFile[]> {
    return (await this.listChildren(accessToken, parentId)).filter(
      (child) => this.virtualName(child.name, child.mimeType) === name,
    )
  }

  protected toTreeSyncState(
    scan: GoogleDriveTreeScan,
    pageToken: string,
  ): GoogleDriveTreeSyncState {
    return {
      pageToken,
      fileIds: scan.fileIds,
      folderIds: scan.folderIds,
      driveId: scan.driveId,
    }
  }

  protected isTreeChangeRelevant(
    change: DriveChange,
    state: GoogleDriveTreeSyncState,
  ): boolean {
    if (state.fileIds.has(change.fileId)) {
      return true
    }
    return Boolean(
      change.file?.parents?.some((parentId) => state.folderIds.has(parentId)),
    )
  }

  protected async getStartPageToken(
    accessToken: string,
    driveId?: string,
  ): Promise<string> {
    const url = new URL(`${GOOGLE_DRIVE_API_URL}/changes/startPageToken`)
    url.searchParams.set('supportsAllDrives', 'true')
    if (driveId) {
      url.searchParams.set('driveId', driveId)
    }
    const response = await this.requestJson<DriveStartPageToken>(accessToken, url)
    if (!response.startPageToken) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveStartPageTokenMissing',
          'Google Drive did not return a change tracking token.',
        ),
      )
    }
    return response.startPageToken
  }

  protected async listChanges(
    accessToken: string,
    startPageToken: string,
    driveId?: string,
  ): Promise<DriveChangesSinceToken> {
    const changes: DriveChange[] = []
    let pageToken = startPageToken
    while (true) {
      const url = new URL(`${GOOGLE_DRIVE_API_URL}/changes`)
      url.searchParams.set('pageToken', pageToken)
      url.searchParams.set('pageSize', '1000')
      url.searchParams.set('includeRemoved', 'true')
      url.searchParams.set('includeItemsFromAllDrives', 'true')
      url.searchParams.set('supportsAllDrives', 'true')
      url.searchParams.set('spaces', 'drive')
      url.searchParams.set(
        'fields',
        'nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,mimeType,driveId,parents,trashed,size,createdTime,modifiedTime,version,capabilities(canDownload)))',
      )
      if (driveId) {
        url.searchParams.set('driveId', driveId)
      }

      const page = await this.requestJson<DriveChangeList>(accessToken, url)
      changes.push(...(page.changes ?? []))
      if (page.nextPageToken) {
        pageToken = page.nextPageToken
        continue
      }
      if (!page.newStartPageToken) {
        throw new Error(
          nls.localize(
            'rockit/remoteStorage/googleDriveNextPageTokenMissing',
            'Google Drive did not return the next change tracking token.',
          ),
        )
      }
      return { changes, newStartPageToken: page.newStartPageToken }
    }
  }

  protected async getFile(accessToken: string, fileId: string): Promise<DriveFile> {
    const url = new URL(`${GOOGLE_DRIVE_API_URL}/files/${encodeURIComponent(fileId)}`)
    url.searchParams.set(
      'fields',
      'id,name,mimeType,driveId,parents,trashed,size,createdTime,modifiedTime,version,capabilities(canDownload)',
    )
    url.searchParams.set('supportsAllDrives', 'true')
    return this.requestJson<DriveFile>(accessToken, url)
  }

  protected async listChildren(
    accessToken: string,
    folderId: string,
  ): Promise<DriveFile[]> {
    const files: DriveFile[] = []
    let pageToken: string | undefined
    do {
      const url = new URL(`${GOOGLE_DRIVE_API_URL}/files`)
      url.searchParams.set(
        'q',
        `'${folderId.replace(/'/g, "\\'")}' in parents and trashed = false`,
      )
      url.searchParams.set(
        'fields',
        'nextPageToken,files(id,name,mimeType,driveId,parents,trashed,size,createdTime,modifiedTime,version,capabilities(canDownload))',
      )
      url.searchParams.set('pageSize', '1000')
      url.searchParams.set('supportsAllDrives', 'true')
      url.searchParams.set('includeItemsFromAllDrives', 'true')
      if (pageToken) {
        url.searchParams.set('pageToken', pageToken)
      }
      const page = await this.requestJson<DriveFileList>(accessToken, url)
      files.push(...(page.files ?? []))
      pageToken = page.nextPageToken
    } while (pageToken)
    return files
  }

  protected async readFileContent(
    accessToken: string,
    file: DriveFile,
  ): Promise<Uint8Array> {
    if (file.capabilities?.canDownload === false) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveDownloadNotPermitted',
          'Download is not permitted for: {0}',
          file.name,
        ),
      )
    }
    let url: URL
    if (file.mimeType.startsWith(GOOGLE_MIME_PREFIX)) {
      const format = EXPORT_FORMATS[file.mimeType]
      if (!format) {
        throw new Error(
          nls.localize(
            'rockit/remoteStorage/googleDriveUnsupportedFileType',
            'Unsupported Google file type: {0}',
            file.name,
          ),
        )
      }
      url = new URL(`${GOOGLE_DRIVE_API_URL}/files/${encodeURIComponent(file.id)}/export`)
      url.searchParams.set('mimeType', format.mimeType)
    } else {
      url = new URL(`${GOOGLE_DRIVE_API_URL}/files/${encodeURIComponent(file.id)}`)
      url.searchParams.set('alt', 'media')
      url.searchParams.set('supportsAllDrives', 'true')
    }
    const response = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    if (!response.ok) {
      throw new Error(
        await this.responseError(
          response,
          nls.localize(
            'rockit/remoteStorage/googleDriveReadFailed',
            'Google Drive read failed',
          ),
        ),
      )
    }
    return new Uint8Array(await response.arrayBuffer())
  }

  protected async requestJson<T>(accessToken: string, url: URL): Promise<T> {
    const response = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    if (!response.ok) {
      throw new Error(
        await this.responseError(
          response,
          nls.localize(
            'rockit/remoteStorage/googleDriveRequestFailed',
            'Google Drive request failed',
          ),
        ),
      )
    }
    return (await response.json()) as T
  }

  protected async createFileContent(
    accessToken: string,
    parentId: string,
    name: string,
    content: Uint8Array,
  ): Promise<DriveFile> {
    const boundary = `rockit_${this.randomBase64Url(24)}`
    const prefix = [
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      JSON.stringify({
        name,
        parents: [parentId],
        mimeType: this.contentType(name),
      }),
      `--${boundary}`,
      `Content-Type: ${this.contentType(name)}`,
      '',
    ].join('\r\n')
    const suffix = `\r\n--${boundary}--\r\n`
    const body = this.concatBytes(
      new TextEncoder().encode(`${prefix}\r\n`),
      content,
      new TextEncoder().encode(suffix),
    )
    const url = new URL(`${GOOGLE_DRIVE_UPLOAD_API_URL}/files`)
    url.searchParams.set('uploadType', 'multipart')
    url.searchParams.set('supportsAllDrives', 'true')
    url.searchParams.set('fields', 'id,name,mimeType,modifiedTime,version')
    const response = await fetch(url.toString(), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body: this.toArrayBuffer(body),
    })
    if (!response.ok) {
      throw new Error(
        await this.responseError(
          response,
          nls.localize(
            'rockit/remoteStorage/googleDriveCreateFileFailed',
            'Could not create Google Drive file',
          ),
        ),
      )
    }
    return (await response.json()) as DriveFile
  }

  protected async updateFileContent(
    accessToken: string,
    fileId: string,
    name: string,
    content: Uint8Array,
  ): Promise<DriveFile> {
    const url = new URL(
      `${GOOGLE_DRIVE_UPLOAD_API_URL}/files/${encodeURIComponent(fileId)}`,
    )
    url.searchParams.set('uploadType', 'media')
    url.searchParams.set('supportsAllDrives', 'true')
    url.searchParams.set('fields', 'id,name,mimeType,modifiedTime,version')
    const response = await fetch(url.toString(), {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': this.contentType(name),
      },
      body: this.toArrayBuffer(content),
    })
    if (!response.ok) {
      throw new Error(
        await this.responseError(
          response,
          nls.localize(
            'rockit/remoteStorage/googleDriveWriteFailed',
            'Google Drive write failed',
          ),
        ),
      )
    }
    return (await response.json()) as DriveFile
  }

  protected rememberFileVersion(
    file: DriveFile,
    resourceUri?: string,
  ): boolean {
    const fingerprint = this.fileVersionFingerprint(file)
    if (fingerprint) {
      const known = this.knownFileVersions.get(file.id)
      if (!known || this.isSameOrNewerFileVersion(fingerprint, known)) {
        this.knownFileVersions.set(file.id, fingerprint)
      } else {
        if (resourceUri) {
          this.knownResourceFileIds.set(resourceUri, file.id)
        }
        return false
      }
    }
    if (resourceUri) {
      this.knownResourceFileIds.set(resourceUri, file.id)
    }
    return true
  }

  protected rememberFileContent(
    file: DriveFile,
    resourceUri: string,
    content: Uint8Array,
  ): void {
    if (this.rememberFileVersion(file, resourceUri)) {
      this.knownFileContents.set(file.id, content.slice())
      this.previewedFileVersions.delete(file.id)
      this.pendingPreviewVersions.delete(file.id)
    }
  }

  protected isSameOrNewerFileVersion(
    candidate: string,
    known: string,
  ): boolean {
    const candidateVersion = this.numericDriveVersion(candidate)
    const knownVersion = this.numericDriveVersion(known)
    if (candidateVersion === undefined || knownVersion === undefined) {
      return true
    }
    return (
      candidateVersion.length > knownVersion.length ||
      (candidateVersion.length === knownVersion.length &&
        candidateVersion >= knownVersion)
    )
  }

  protected numericDriveVersion(fingerprint: string): string | undefined {
    const match = /^version:(\d+)$/.exec(fingerprint)
    return match ? match[1].replace(/^0+(?=\d)/, '') : undefined
  }

  protected async tryMergeMetadataConflict(
    accessToken: string,
    file: DriveFile,
    resourceUri: string,
    localContent: Uint8Array,
    previewBaseContent?: Uint8Array,
    resolutions: Readonly<Record<string, RemoteFieldResolution>> = {},
  ): Promise<
    | RemoteMergeResult
    | {
        status: 'invalid-json'
        source: 'base' | 'local' | 'remote'
        message: string
      }
    | undefined
  > {
    if (
      file.name.toLowerCase() !== 'ro-crate-metadata.json' ||
      this.knownResourceFileIds.get(resourceUri) !== file.id
    ) {
      return undefined
    }
    const baseContent = previewBaseContent ?? this.knownFileContents.get(file.id)
    if (!baseContent) {
      return undefined
    }
    let remoteContent: Uint8Array
    try {
      remoteContent = await this.readFileContent(accessToken, file)
    } catch (error) {
      console.warn('Could not three-way merge Google Drive RO-Crate metadata:', error)
      return undefined
    }
    const decoder = new TextDecoder()
    const inputs = [
      ['base', baseContent],
      ['local', localContent],
      ['remote', remoteContent],
    ] as const
    const values: unknown[] = []
    for (const [source, input] of inputs) {
      try {
        values.push(JSON.parse(decoder.decode(input)) as unknown)
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Unknown JSON parsing error'
        console.warn(
          `Could not three-way merge Google Drive RO-Crate metadata: invalid ${source} JSON:`,
          error,
        )
        return {
          status: 'invalid-json',
          source,
          message: message.slice(0, 300),
        }
      }
    }
    return mergeRemoteRoCrate(values[0], values[1], values[2], resolutions)
  }

  protected hasRemoteConflict(file: DriveFile, resourceUri?: string): boolean {
    const knownFileId = resourceUri
      ? this.knownResourceFileIds.get(resourceUri)
      : undefined
    if (knownFileId && knownFileId !== file.id) {
      return true
    }
    const known = this.knownFileVersions.get(file.id)
    const current = this.fileVersionFingerprint(file)
    if (!known || !current || known === current) {
      return false
    }
    // Drive list/read calls can briefly return an older version immediately
    // after a write. It is not a new remote edit and must not reopen a merge.
    if (!this.isSameOrNewerFileVersion(current, known)) {
      return false
    }
    return true
  }

  protected fileRevision(file: DriveFile): string {
    return `${file.id}:${this.fileVersionFingerprint(file) || 'unknown'}`
  }

  protected fileVersionFingerprint(file: DriveFile): string | undefined {
    if (file.version) {
      return `version:${file.version}`
    }
    if (file.modifiedTime) {
      return `modified:${file.modifiedTime}`
    }
    return undefined
  }

  protected toRemoteResourceIdentity(
    rootId: string,
    file: DriveFile,
    path: string,
    entry = this.toEntry(file),
  ): RemoteResourceIdentity {
    return {
      providerId: GOOGLE_DRIVE_PROVIDER_ID,
      rootId,
      fileId: file.id,
      revision:
        this.fileVersionFingerprint(file) ??
        `stat:${entry.mtime}:${entry.ctime}:${entry.size}`,
      path,
      modifiedAt: file.modifiedTime
        ? this.timestamp(file.modifiedTime)
        : undefined,
    }
  }

  protected contentType(name: string): string {
    const lowerName = name.toLowerCase()
    if (lowerName.endsWith('.json')) {
      return 'application/json; charset=UTF-8'
    }
    if (lowerName.endsWith('.html') || lowerName.endsWith('.htm')) {
      return 'text/html; charset=UTF-8'
    }
    return 'text/plain; charset=UTF-8'
  }

  protected concatBytes(...parts: Uint8Array[]): Uint8Array {
    const result = new Uint8Array(
      parts.reduce((length, part) => length + part.byteLength, 0),
    )
    let offset = 0
    for (const part of parts) {
      result.set(part, offset)
      offset += part.byteLength
    }
    return result
  }

  protected toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    return copy.buffer
  }

  protected async responseError(response: Response, prefix: string): Promise<string> {
    const body = await response.text().catch(() => '')
    const detail = body.trim().slice(0, 500) || response.statusText
    return `${prefix} (HTTP ${response.status})${detail ? `: ${detail}` : ''}`
  }

  protected isSupportedEntry(file: DriveFile): boolean {
    return (
      file.mimeType !== SHORTCUT_MIME_TYPE &&
      (!file.mimeType.startsWith(GOOGLE_MIME_PREFIX) ||
        file.mimeType === FOLDER_MIME_TYPE ||
        Boolean(EXPORT_FORMATS[file.mimeType]))
    )
  }

  protected toEntry(file: DriveFile): GoogleDriveEntry {
    return {
      name: this.virtualName(file.name, file.mimeType),
      type: file.mimeType === FOLDER_MIME_TYPE ? 'directory' : 'file',
      size: Number(file.size ?? 0),
      ctime: this.timestamp(file.createdTime),
      mtime: this.timestamp(file.modifiedTime),
    }
  }

  protected virtualName(name: string, mimeType?: string): string {
    let result = name.replace(/\//g, '∕')
    const exportExtension = mimeType ? EXPORT_FORMATS[mimeType]?.extension : undefined
    if (exportExtension && !result.toLowerCase().endsWith(exportExtension)) {
      result += exportExtension
    }
    if (!result || result === '.' || result === '..') {
      return `_${result || 'untitled'}`
    }
    return result
  }

  protected driveName(virtualName: string, file: DriveFile): string {
    const extension = EXPORT_FORMATS[file.mimeType]?.extension
    if (
      extension &&
      virtualName.length > extension.length &&
      virtualName.toLowerCase().endsWith(extension)
    ) {
      return virtualName.slice(0, -extension.length)
    }
    return virtualName
  }

  protected isWithinPath(parent: string[], candidate: string[]): boolean {
    return (
      candidate.length >= parent.length &&
      parent.every((segment, index) => candidate[index] === segment)
    )
  }

  protected timestamp(value?: string): number {
    const timestamp = value ? Date.parse(value) : 0
    return Number.isFinite(timestamp) ? timestamp : 0
  }

  protected listen(server: Server): Promise<number> {
    return new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        const address = server.address()
        if (!address || typeof address === 'string') {
          reject(
            new Error(
              nls.localize(
                'rockit/remoteStorage/googleDriveCallbackPortFailed',
                'Could not determine the Google Drive callback port.',
              ),
            ),
          )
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
      this.rejectAuthorization(
        this.activeRequestId,
        new Error(
          nls.localize(
            'rockit/remoteStorage/googleDriveAuthorizationReplaced',
            'A newer Google Drive authorization replaced this request.',
          ),
        ),
      )
    }
    this.closeActiveServer()
  }

  protected rejectAuthorization(requestId: string, error: unknown): void {
    this.pendingAuthorizations.get(requestId)?.ready.reject(error)
  }

  protected validateBrowserRedirectUri(value: string): string {
    let redirectUri: URL
    try {
      redirectUri = new URL(value)
    } catch {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveInvalidRedirectUri',
          'Invalid Google Drive browser redirect URI.',
        ),
      )
    }
    if (
      !['http:', 'https:'].includes(redirectUri.protocol) ||
      redirectUri.username ||
      redirectUri.password ||
      redirectUri.hash ||
      !redirectUri.pathname.endsWith(CALLBACK_PATH)
    ) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDriveInvalidRedirectUri',
          'Invalid Google Drive browser redirect URI.',
        ),
      )
    }
    return redirectUri.toString()
  }

  protected browserCallbackError(
    status: number,
    message: string,
  ): GoogleDriveBrowserCallbackResult {
    return {
      body: message,
      contentType: 'text/plain; charset=utf-8',
      status,
    }
  }

  protected browserSuccessPage(): string {
    return this.successPage(true)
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

  protected respondSuccess(response: ServerResponse): void {
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
    })
    response.end(this.successPage(false))
  }

  protected successPage(closePopup: boolean): string {
    const title = nls.localize(
      'rockit/remoteStorage/googleDriveReturnTitle',
      'Return to RocKIT',
    )
    const heading = nls.localize(
      'rockit/remoteStorage/googleDriveReturning',
      'Returning to RocKIT…',
    )
    const connected = nls.localize(
      'rockit/remoteStorage/googleDriveConnected',
      'Google Drive is connected. Choose a folder in RocKIT.',
    )
    const close = nls.localize(
      'rockit/remoteStorage/googleDriveCloseTab',
      'You can close this tab.',
    )
    const language = (nls.locale || 'en').replace('_', '-')
    const closeScript = closePopup
      ? '<script>if(window.opener){window.opener.focus();window.close()}</script>'
      : ''
    return `<!doctype html>
<html lang="${language}">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${title}</title>
    <style>body{font-family:system-ui,sans-serif;max-width:36rem;margin:4rem auto;padding:0 1.5rem;line-height:1.5}</style>
  </head>
  <body>
    <h1>${heading}</h1>
    <p>${connected}</p>
    <p>${close}</p>
    ${closeScript}
  </body>
</html>`
  }
}
