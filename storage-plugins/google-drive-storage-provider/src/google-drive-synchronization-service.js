// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { FOLDER_MIME_TYPE, GoogleDriveApiError } = require('./google-drive-api-client')

const PROVIDER_ID = 'google-drive'
const GOOGLE_MIME_PREFIX = 'application/vnd.google-apps.'
const DEFAULT_PAGE_SIZE = 100
const MAX_PAGE_SIZE = 1_000
const CURSOR_PREFIX = 'gdrive:'

/** Implements protocol synchronization operations over stable Drive file IDs. */
class GoogleDriveSynchronizationService {
  constructor(apiClient, fileSystemProvider, changeSource, options = {}) {
    this.apiClient = apiClient
    this.fileSystemProvider = fileSystemProvider
    this.changeSource = changeSource
    this.now = options.now ?? Date.now
    this.accountId = this.nonEmptyString(options.accountId)
    this.roots = new Map()
  }

  async resolveResource(input) {
    const locators = [input?.uri, input?.path, input?.fileId].filter(
      (value) => typeof value === 'string' && value.length > 0,
    )
    if (locators.length !== 1) {
      throw this.invalidRequest('Exactly one resource locator is required.')
    }

    let file
    let path
    let root
    if (input.uri) {
      const location = this.fileSystemProvider.parseResource(this.toUriLike(input.uri))
      root = input.root
        ? this.validateRoot(input.root)
        : this.validateRoot({ providerId: PROVIDER_ID, rootId: location.rootId })
      if (location.rootId !== root.rootId) {
        throw this.invalidRequest('The resource URI is outside the requested root.')
      }
      file = await this.fileSystemProvider.resolveSegments(root.rootId, location.segments)
      path = this.pathFromSegments(location.segments)
    } else {
      root = this.validateRoot(input?.root)
    }
    if (input.fileId) {
      file = await this.apiClient.getFile(input.fileId)
      path = await this.pathWithinRoot(root.rootId, file)
      if (path === undefined) {
        throw new GoogleDriveApiError(
          'not-found',
          'The Google Drive resource is outside the requested root.',
          { retryable: false },
        )
      }
    } else if (input.path) {
      const segments = this.pathSegments(input.path)
      file = await this.fileSystemProvider.resolveSegments(root.rootId, segments)
      path = this.pathFromSegments(segments)
    }
    return this.resource(root, file, path)
  }

  async writeFile(input) {
    const root = this.validateRoot(input?.resource)
    const fileId = this.nonEmptyString(input?.resource?.fileId)
    const expectedRevision = this.nonEmptyString(input?.expectedRevision)
    if (!fileId || !expectedRevision) {
      throw this.invalidRequest('A file ID and expected revision are required.')
    }
    const content = this.decodeBase64(input?.contentBase64)
    const current = await this.apiClient.getFile(fileId)
    const path = await this.pathWithinRoot(root.rootId, current)
    if (path === undefined) {
      throw new GoogleDriveApiError(
        'not-found',
        'The Google Drive file is outside the requested root.',
        { retryable: false },
      )
    }
    if (current.mimeType === FOLDER_MIME_TYPE) {
      throw new GoogleDriveApiError(
        'invalid-request',
        'A Google Drive folder cannot be written as a file.',
        { retryable: false },
      )
    }
    if (current.mimeType.startsWith(GOOGLE_MIME_PREFIX)) {
      throw new GoogleDriveApiError(
        'read-only',
        'Google-native files cannot be replaced through the binary synchronization operation.',
        { retryable: false },
      )
    }
    const currentRevision = this.fileRevision(current)
    if (currentRevision !== expectedRevision) {
      throw new GoogleDriveApiError(
        'revision-mismatch',
        'The Google Drive file changed after it was read.',
        {
          retryable: false,
          details: { expectedRevision, currentRevision },
        },
      )
    }
    const updated = await this.apiClient.updateFileContent(
      current.id,
      current.mimeType || 'application/octet-stream',
      content,
    )
    const identity = this.identity(root, updated, path)
    const state = this.roots.get(this.rootKey(root))
    if (state) {
      state.snapshot.set(updated.id, {
        identity,
        kind: 'file',
      })
    }
    return { identity }
  }

  async readRevision(resource, revision) {
    const root = this.validateRoot(resource)
    const fileId = this.nonEmptyString(resource?.fileId)
    if (!fileId || !this.nonEmptyString(revision)) {
      throw this.invalidRequest('A file ID and revision are required.')
    }
    const file = await this.apiClient.getFile(fileId)
    if ((await this.pathWithinRoot(root.rootId, file)) === undefined) {
      throw new GoogleDriveApiError(
        'not-found',
        'The Google Drive file is outside the requested root.',
        { retryable: false },
      )
    }
    if (file.mimeType === FOLDER_MIME_TYPE) {
      throw this.invalidRequest('A folder has no readable file revision.')
    }
    if (this.fileRevision(file) === revision) {
      return this.readCurrentFile(file)
    }
    if (file.mimeType.startsWith(GOOGLE_MIME_PREFIX)) {
      throw new GoogleDriveApiError(
        'unsupported',
        'Historical revisions of Google-native files cannot be exported through Drive v3.',
        { retryable: false },
      )
    }
    const revisionData = this.parseRevision(revision)
    if (revisionData?.fileId !== file.id || !revisionData?.headRevisionId) {
      throw new GoogleDriveApiError(
        'unsupported',
        'This Google Drive revision does not have downloadable binary content.',
        { retryable: false },
      )
    }
    return this.apiClient.downloadRevision(file.id, revisionData.headRevisionId)
  }

  async getChanges(input) {
    const root = this.validateRoot(input?.root)
    const pageSize = this.pageSize(input?.pageSize)
    const rootKey = this.rootKey(root)
    let state = this.roots.get(rootKey)

    if (input?.cursor === undefined) {
      state = await this.createBaseline(root)
      this.roots.set(rootKey, state)
      return this.changePage([], state.cursor, false)
    }
    const cursor = this.parseCursor(input.cursor)
    if (!cursor || cursor.rootId !== root.rootId) {
      throw this.invalidRequest(
        'The Google Drive change cursor is invalid for this root.',
      )
    }
    if (!state) {
      state = await this.createBaseline(root)
      this.roots.set(rootKey, state)
      return this.changePage([], state.cursor, false, true)
    }
    if (input.cursor === state.lastRequestCursor && state.lastResponse) {
      return this.copy(state.lastResponse)
    }
    if (input.cursor !== state.cursor) {
      throw this.invalidRequest(
        'The Google Drive change cursor is stale or out of order.',
      )
    }

    try {
      if (state.pending.length === 0) {
        const page = await this.changeSource.getChanges(state.driveCursor, state.driveId)
        const nextState = { ...state, snapshot: new Map(state.snapshot) }
        state.pending = await this.translateChanges(root, nextState, page.changes)
        state.snapshot = nextState.snapshot
        state.pendingDriveCursor = page.cursor
      }
      const changes = state.pending.splice(0, pageSize)
      const hasMore = state.pending.length > 0
      if (!hasMore) {
        state.driveCursor = state.pendingDriveCursor
        state.pendingDriveCursor = undefined
      }
      const requestCursor = state.cursor
      state.sequence += 1
      state.cursor = this.cursor(root.rootId, state.sequence)
      const response = this.changePage(changes, state.cursor, hasMore)
      state.lastRequestCursor = requestCursor
      state.lastResponse = this.copy(response)
      return response
    } catch (error) {
      if (error instanceof GoogleDriveApiError && error.details?.httpStatus === 410) {
        state = await this.createBaseline(root)
        this.roots.set(rootKey, state)
        return this.changePage([], state.cursor, false, true)
      }
      throw error
    }
  }

  exportRootState(rootReference) {
    const root = this.validateRoot(rootReference)
    const state = this.roots.get(this.rootKey(root))
    if (!state) return undefined
    return this.copy({
      version: 1,
      root: state.root,
      driveId: state.driveId,
      driveCursor: state.driveCursor,
      sequence: state.sequence,
      cursor: state.cursor,
      snapshot: [...state.snapshot.entries()],
      pending: state.pending,
      pendingDriveCursor: state.pendingDriveCursor,
    })
  }

  restoreRootState(value) {
    if (!value || value.version !== 1 || !Array.isArray(value.snapshot)) {
      return false
    }
    let root
    try {
      root = this.validateRoot(value.root)
    } catch {
      return false
    }
    const cursor = this.parseCursor(value.cursor)
    if (
      !cursor ||
      cursor.rootId !== root.rootId ||
      !this.nonEmptyString(value.driveCursor) ||
      !Number.isInteger(value.sequence) ||
      value.sequence < 0 ||
      !Array.isArray(value.pending)
    ) {
      return false
    }
    const snapshot = new Map()
    for (const entry of value.snapshot) {
      if (
        !Array.isArray(entry) ||
        typeof entry[0] !== 'string' ||
        !this.validObservation(entry[1], root)
      ) {
        return false
      }
      snapshot.set(entry[0], this.copy(entry[1]))
    }
    this.roots.set(this.rootKey(root), {
      root,
      driveId: this.nonEmptyString(value.driveId),
      driveCursor: value.driveCursor,
      sequence: value.sequence,
      cursor: value.cursor,
      snapshot,
      pending: this.copy(value.pending),
      pendingDriveCursor: this.nonEmptyString(value.pendingDriveCursor),
      lastRequestCursor: undefined,
      lastResponse: undefined,
    })
    return true
  }

  async createBaseline(root) {
    const rootFile = await this.apiClient.getFile(root.rootId)
    if (!this.fileSystemProvider.isSupportedEntry(rootFile)) {
      throw this.invalidRequest('The requested Google Drive root is not a supported file or folder.')
    }
    const driveCursor = await this.changeSource.getStartCursor(rootFile.driveId)
    const snapshot = await this.scanRoot(root, rootFile)
    return {
      root,
      driveId: rootFile.driveId,
      driveCursor,
      sequence: 0,
      cursor: this.cursor(root.rootId, 0),
      snapshot,
      pending: [],
      pendingDriveCursor: undefined,
      lastRequestCursor: undefined,
      lastResponse: undefined,
    }
  }

  async scanRoot(root, rootFile) {
    const snapshot = new Map()
    const pending = [{ file: rootFile, path: '/' }]
    while (pending.length > 0) {
      const current = pending.shift()
      const observation = this.observation(root, current.file, current.path)
      snapshot.set(current.file.id, observation)
      if (current.file.mimeType !== FOLDER_MIME_TYPE) continue
      const children = await this.apiClient.listChildren(current.file.id)
      for (const child of children) {
        if (!this.fileSystemProvider.isSupportedEntry(child)) continue
        const name = this.fileSystemProvider.virtualName(child.name, child.mimeType)
        pending.push({
          file: child,
          path: current.path === '/' ? `/${name}` : `${current.path}/${name}`,
        })
      }
    }
    return snapshot
  }

  async translateChanges(root, state, driveChanges) {
    const result = []
    for (const change of driveChanges) {
      const previous = state.snapshot.get(change.fileId)
      const file = change.file
      if (change.removed || file?.trashed || !file) {
        if (previous) {
          result.push({
            kind: 'deleted',
            identity: previous.identity,
            resourceKind: previous.kind,
          })
          state.snapshot.delete(change.fileId)
          if (previous.kind === 'folder') {
            this.removeDescendants(state.snapshot, previous.identity.path, result)
          }
        }
        continue
      }

      const path = await this.pathWithinRoot(root.rootId, file)
      if (path === undefined) {
        if (previous) {
          result.push({
            kind: 'deleted',
            identity: previous.identity,
            resourceKind: previous.kind,
          })
          state.snapshot.delete(change.fileId)
          if (previous.kind === 'folder') {
            this.removeDescendants(state.snapshot, previous.identity.path, result)
          }
        }
        continue
      }
      if (!this.fileSystemProvider.isSupportedEntry(file)) {
        if (previous) {
          result.push({
            kind: 'deleted',
            identity: previous.identity,
            resourceKind: previous.kind,
          })
          state.snapshot.delete(change.fileId)
          if (previous.kind === 'folder') {
            this.removeDescendants(state.snapshot, previous.identity.path, result)
          }
        }
        continue
      }
      const current = this.observation(root, file, path)
      state.snapshot.set(file.id, current)
      if (!previous) {
        result.push({
          kind: 'created',
          identity: current.identity,
          resourceKind: current.kind,
        })
        if (current.kind === 'folder') {
          await this.addDescendants(root, state.snapshot, file, path, result)
        }
        continue
      }
      if (previous.identity.path !== current.identity.path) {
        result.push({
          kind:
            this.parentPath(previous.identity.path) ===
            this.parentPath(current.identity.path)
              ? 'renamed'
              : 'moved',
          identity: current.identity,
          resourceKind: current.kind,
          previousPath: previous.identity.path,
          previousRevision: previous.identity.revision,
        })
        if (current.kind === 'folder') {
          this.rebaseDescendants(
            state.snapshot,
            previous.identity.path,
            current.identity.path,
            result,
          )
        }
        continue
      }
      if (previous.identity.revision !== current.identity.revision) {
        result.push({
          kind: 'modified',
          identity: current.identity,
          resourceKind: current.kind,
          previousRevision: previous.identity.revision,
        })
      }
    }
    return result
  }

  async addDescendants(root, snapshot, folder, folderPath, result) {
    const pending = [{ folder, path: folderPath }]
    while (pending.length > 0) {
      const current = pending.shift()
      const children = await this.apiClient.listChildren(current.folder.id)
      for (const child of children) {
        if (!this.fileSystemProvider.isSupportedEntry(child)) continue
        const name = this.fileSystemProvider.virtualName(child.name, child.mimeType)
        const path = current.path === '/' ? `/${name}` : `${current.path}/${name}`
        const observation = this.observation(root, child, path)
        snapshot.set(child.id, observation)
        result.push({
          kind: 'created',
          identity: observation.identity,
          resourceKind: observation.kind,
        })
        if (observation.kind === 'folder') {
          pending.push({ folder: child, path })
        }
      }
    }
  }

  removeDescendants(snapshot, folderPath, result) {
    const prefix = `${folderPath}/`
    for (const [fileId, observation] of [...snapshot]) {
      if (!observation.identity.path.startsWith(prefix)) continue
      result.push({
        kind: 'deleted',
        identity: observation.identity,
        resourceKind: observation.kind,
      })
      snapshot.delete(fileId)
    }
  }

  rebaseDescendants(snapshot, previousFolderPath, currentFolderPath, result) {
    const prefix = `${previousFolderPath}/`
    for (const [fileId, observation] of snapshot) {
      if (!observation.identity.path.startsWith(prefix)) continue
      const previousPath = observation.identity.path
      const identity = {
        ...observation.identity,
        path: `${currentFolderPath}${previousPath.slice(previousFolderPath.length)}`,
      }
      snapshot.set(fileId, { ...observation, identity })
      result.push({
        kind: 'moved',
        identity,
        resourceKind: observation.kind,
        previousPath,
        previousRevision: observation.identity.revision,
      })
    }
  }

  async pathWithinRoot(rootId, file) {
    if (file.id === rootId) return '/'
    const segments = [this.fileSystemProvider.virtualName(file.name, file.mimeType)]
    const visited = new Set([file.id])
    let parentId = file.parents?.[0]
    while (parentId) {
      if (parentId === rootId) return `/${segments.join('/')}`
      if (visited.has(parentId)) return undefined
      visited.add(parentId)
      let parent
      try {
        parent = await this.apiClient.getFile(parentId)
      } catch (error) {
        if (error instanceof GoogleDriveApiError && error.code === 'not-found') {
          return undefined
        }
        throw error
      }
      segments.unshift(this.fileSystemProvider.virtualName(parent.name, parent.mimeType))
      parentId = parent.parents?.[0]
    }
    return undefined
  }

  resource(root, file, path) {
    const kind = file.mimeType === FOLDER_MIME_TYPE ? 'folder' : 'file'
    return {
      identity: this.identity(root, file, path),
      kind,
      name: this.fileSystemProvider.virtualName(file.name, file.mimeType),
      ...(file.parents?.[0] ? { parentFileId: file.parents[0] } : {}),
      ...(kind === 'file' ? { size: Number(file.size ?? 0) } : {}),
    }
  }

  validObservation(value, root) {
    const identity = value?.identity
    return (
      (value?.kind === 'file' || value?.kind === 'folder') &&
      identity?.providerId === PROVIDER_ID &&
      identity.rootId === root.rootId &&
      typeof identity.fileId === 'string' &&
      typeof identity.revision === 'string' &&
      typeof identity.path === 'string'
    )
  }

  observation(root, file, path) {
    return {
      identity: this.identity(root, file, path),
      kind: file.mimeType === FOLDER_MIME_TYPE ? 'folder' : 'file',
    }
  }

  identity(root, file, path) {
    return {
      providerId: PROVIDER_ID,
      ...(root.accountId ? { accountId: root.accountId } : {}),
      rootId: root.rootId,
      fileId: file.id,
      revision: this.fileRevision(file),
      path,
      ...(file.modifiedTime
        ? { modifiedAt: this.fileSystemProvider.timestamp(file.modifiedTime) }
        : {}),
    }
  }

  fileRevision(file) {
    const value = {
      fileId: file.id,
      ...(file.version !== undefined ? { version: String(file.version) } : {}),
      ...(file.headRevisionId ? { headRevisionId: String(file.headRevisionId) } : {}),
      ...(file.modifiedTime ? { modifiedTime: file.modifiedTime } : {}),
      ...(file.md5Checksum ? { md5Checksum: file.md5Checksum } : {}),
    }
    if (Object.keys(value).length === 0) {
      value.stat = `${Number(file.size ?? 0)}:${file.createdTime ?? ''}`
    }
    return `drive:${base64Url(JSON.stringify(value))}`
  }

  parseRevision(revision) {
    if (!revision.startsWith('drive:')) return undefined
    try {
      const value = JSON.parse(base64UrlDecode(revision.slice('drive:'.length)))
      return value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : undefined
    } catch {
      return undefined
    }
  }

  async readCurrentFile(file) {
    if (file.mimeType.startsWith(GOOGLE_MIME_PREFIX)) {
      const format = this.fileSystemProvider.exportFormat?.(file.mimeType)
      if (!format) {
        throw new GoogleDriveApiError(
          'unsupported',
          'This Google-native file type cannot be exported.',
          { retryable: false },
        )
      }
      return this.apiClient.exportFile(file.id, format.mimeType)
    }
    return this.apiClient.downloadFile(file.id)
  }

  validateRoot(root) {
    if (
      !root ||
      root.providerId !== PROVIDER_ID ||
      !this.nonEmptyString(root.rootId) ||
      (this.accountId &&
        this.nonEmptyString(root.accountId) &&
        root.accountId.trim() !== this.accountId)
    ) {
      throw this.invalidRequest('The request is outside the Google Drive provider root.')
    }
    return {
      providerId: PROVIDER_ID,
      rootId: root.rootId.trim(),
      ...(this.nonEmptyString(root.accountId) || this.accountId
        ? { accountId: this.nonEmptyString(root.accountId) ?? this.accountId }
        : {}),
    }
  }

  pageSize(value) {
    if (value === undefined) return DEFAULT_PAGE_SIZE
    if (!Number.isFinite(value) || value < 1) {
      throw this.invalidRequest('The change page size must be a positive number.')
    }
    return Math.min(MAX_PAGE_SIZE, Math.floor(value))
  }

  changePage(changes, nextCursor, hasMore, resetRequired = false) {
    return {
      changes,
      nextCursor,
      ...(hasMore ? { hasMore: true } : {}),
      ...(resetRequired ? { resetRequired: true } : {}),
      checkedAt: this.now(),
    }
  }

  cursor(rootId, sequence) {
    return `${CURSOR_PREFIX}${base64Url(JSON.stringify({ rootId, sequence }))}`
  }

  parseCursor(cursor) {
    if (typeof cursor !== 'string' || !cursor.startsWith(CURSOR_PREFIX)) {
      return undefined
    }
    try {
      const value = JSON.parse(base64UrlDecode(cursor.slice(CURSOR_PREFIX.length)))
      return typeof value?.rootId === 'string' &&
        Number.isInteger(value.sequence) &&
        value.sequence >= 0
        ? value
        : undefined
    } catch {
      return undefined
    }
  }

  pathSegments(path) {
    if (typeof path !== 'string') throw this.invalidRequest('A path is required.')
    const segments = path.split('/').filter(Boolean)
    if (segments.some((segment) => segment === '.' || segment === '..')) {
      throw this.invalidRequest('The Google Drive path is invalid.')
    }
    return segments
  }

  pathFromSegments(segments) {
    return segments.length > 0 ? `/${segments.join('/')}` : '/'
  }

  parentPath(path) {
    const index = path.lastIndexOf('/')
    return index <= 0 ? '/' : path.slice(0, index)
  }

  toUriLike(value) {
    let parsed
    let path
    try {
      parsed = new URL(value)
      path = decodeURIComponent(parsed.pathname)
    } catch {
      throw this.invalidRequest('The Google Drive resource URI is invalid.')
    }
    return {
      scheme: parsed.protocol.slice(0, -1),
      authority: parsed.host,
      path,
      toString: () => value,
    }
  }

  decodeBase64(value) {
    if (typeof value !== 'string' || !isCanonicalBase64(value)) {
      throw this.invalidRequest('The file content is not valid base64.')
    }
    return Uint8Array.from(Buffer.from(value, 'base64'))
  }

  rootKey(root) {
    return JSON.stringify([root.accountId ?? '', root.rootId])
  }

  nonEmptyString(value) {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined
  }

  invalidRequest(message) {
    return new GoogleDriveApiError('invalid-request', message, {
      retryable: false,
    })
  }

  copy(value) {
    return JSON.parse(JSON.stringify(value))
  }
}

function isCanonicalBase64(value) {
  if (value === '') return true
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    return false
  }
  const paddingIndex = value.indexOf('=')
  if (paddingIndex !== -1 && paddingIndex < value.length - 2) return false
  return Buffer.from(value, 'base64').toString('base64') === value
}

function base64Url(value) {
  return Buffer.from(value)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')
}

function base64UrlDecode(value) {
  const padding = '='.repeat((4 - (value.length % 4)) % 4)
  return Buffer.from(
    value.replace(/-/g, '+').replace(/_/g, '/') + padding,
    'base64',
  ).toString('utf8')
}

module.exports = {
  GoogleDriveSynchronizationService,
  isCanonicalBase64,
}
