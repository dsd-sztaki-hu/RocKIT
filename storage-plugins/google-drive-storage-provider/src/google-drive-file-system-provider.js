// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { FOLDER_MIME_TYPE, GoogleDriveApiError } = require('./google-drive-api-client')

const GOOGLE_DRIVE_SCHEME = 'gdrive'
const GOOGLE_DRIVE_AUTHORITY = 'drive'
const GOOGLE_MIME_PREFIX = 'application/vnd.google-apps.'
const SHORTCUT_MIME_TYPE = 'application/vnd.google-apps.shortcut'

const EXPORT_FORMATS = Object.freeze({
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
})

/** Adapts the UI-independent Drive API client to VS Code's filesystem API. */
class GoogleDriveFileSystemProvider {
  /**
   * @param {typeof import('vscode')} vscode
   * @param {import('./google-drive-api-client').GoogleDriveApiClient} apiClient
   */
  constructor(vscode, apiClient) {
    this.vscode = vscode
    this.apiClient = apiClient
    this.changeEmitter = new vscode.EventEmitter()
    this.onDidChangeFile = this.changeEmitter.event
    this.watchers = new Set()
    this.watchListeners = new Set()
    this.fileSystemErrors = new WeakSet()
  }

  watch(resource, options = {}) {
    const location = this.parseResource(resource)
    const path = this.resourcePath(resource)
    const pathSegments = path.split('/').filter(Boolean)
    const rootPath = `/${pathSegments.slice(0, 2).join('/')}`
    const rootUri = this.withPath(resource, rootPath)
    const watcher = {
      resource,
      options,
      rootId: location.rootId,
      rootPath,
      rootUri,
      disposed: false,
    }
    this.watchers.add(watcher)
    this.fireWatchChange({
      type: 'added',
      rootId: watcher.rootId,
      rootPath: watcher.rootPath,
      rootUri: watcher.rootUri,
    })
    return {
      dispose: () => {
        if (watcher.disposed) return
        watcher.disposed = true
        this.watchers.delete(watcher)
        this.fireWatchChange({
          type: 'removed',
          rootId: watcher.rootId,
          rootPath: watcher.rootPath,
          rootUri: watcher.rootUri,
        })
      },
    }
  }

  onDidChangeWatch(listener) {
    this.watchListeners.add(listener)
    return { dispose: () => this.watchListeners.delete(listener) }
  }

  async stat(resource) {
    return this.withFileSystemErrors(resource, async () => {
      const file = await this.resolveResource(resource)
      return this.toFileStat(file)
    })
  }

  async readDirectory(resource) {
    return this.withFileSystemErrors(resource, async () => {
      const folder = await this.resolveResource(resource)
      if (folder.mimeType !== FOLDER_MIME_TYPE) {
        throw this.fileSystemError(
          'FileNotADirectory',
          `“${folder.name}” is not a Google Drive folder.`,
        )
      }
      const children = await this.apiClient.listChildren(folder.id)
      return children
        .filter((file) => this.isSupportedEntry(file))
        .map((file) => [this.virtualName(file.name, file.mimeType), this.fileType(file)])
        .sort(([left], [right]) => left.localeCompare(right))
    })
  }

  async readFile(resource) {
    return this.withFileSystemErrors(resource, async () => {
      const file = await this.resolveResource(resource)
      if (file.mimeType === FOLDER_MIME_TYPE) {
        throw this.fileSystemError(
          'FileIsADirectory',
          `“${file.name}” is a Google Drive folder.`,
        )
      }
      if (file.capabilities?.canDownload === false) {
        throw this.fileSystemError(
          'NoPermissions',
          `Download is not permitted for “${file.name}”.`,
        )
      }
      const format = EXPORT_FORMATS[file.mimeType]
      if (file.mimeType.startsWith(GOOGLE_MIME_PREFIX)) {
        if (!format) {
          throw this.fileSystemError(
            'Unavailable',
            `Unsupported Google Drive file type for “${file.name}”.`,
          )
        }
        return this.apiClient.exportFile(file.id, format.mimeType)
      }
      return this.apiClient.downloadFile(file.id)
    })
  }

  async writeFile(resource, content, options) {
    return this.withFileSystemErrors(resource, async () => {
      const { parent, name } = await this.resolveParent(resource)
      const matches = await this.findChildrenByVirtualName(parent.id, name)
      this.assertNoDuplicates(matches, name)
      const existing = matches[0]
      if (existing) {
        if (existing.mimeType === FOLDER_MIME_TYPE) {
          throw this.fileSystemError(
            'FileIsADirectory',
            `Cannot write “${name}” because it is a Google Drive folder.`,
          )
        }
        if (!options?.overwrite) {
          throw this.fileSystemError(
            'FileExists',
            `A Google Drive item named “${name}” already exists.`,
          )
        }
        await this.apiClient.updateFileContent(
          existing.id,
          this.contentType(name),
          content,
        )
        this.fireChange(this.vscode.FileChangeType.Changed, resource)
        return
      }
      if (!options?.create) {
        throw this.fileSystemError('FileNotFound', `Google Drive item not found: ${name}`)
      }
      await this.apiClient.createFile(parent.id, name, this.contentType(name), content)
      this.fireChange(this.vscode.FileChangeType.Created, resource)
    })
  }

  async createDirectory(resource) {
    return this.withFileSystemErrors(resource, async () => {
      const { parent, name } = await this.resolveParent(resource)
      const matches = await this.findChildrenByVirtualName(parent.id, name)
      this.assertNoDuplicates(matches, name)
      if (matches.length === 1) {
        if (matches[0].mimeType === FOLDER_MIME_TYPE) {
          return
        }
        throw this.fileSystemError(
          'FileExists',
          `A Google Drive item named “${name}” already exists.`,
        )
      }
      await this.apiClient.createFolder(parent.id, name)
      this.fireChange(this.vscode.FileChangeType.Created, resource)
    })
  }

  async delete(resource, options) {
    return this.withFileSystemErrors(resource, async () => {
      const location = this.parseResource(resource)
      if (location.segments.length === 0) {
        throw this.fileSystemError(
          'NoPermissions',
          'The Google Drive workspace root cannot be deleted.',
        )
      }
      const file = await this.resolveSegments(location.rootId, location.segments)
      if (file.mimeType === FOLDER_MIME_TYPE && !options?.recursive) {
        const children = await this.apiClient.listChildren(file.id)
        if (children.length > 0) {
          throw this.fileSystemError(
            'NoPermissions',
            `Google Drive folder “${file.name}” is not empty.`,
          )
        }
      }
      await this.apiClient.deleteFile(file.id)
      this.fireChange(this.vscode.FileChangeType.Deleted, resource)
    })
  }

  async rename(sourceResource, targetResource, options) {
    return this.withFileSystemErrors(
      sourceResource,
      async () => {
        if (this.resourceKey(sourceResource) === this.resourceKey(targetResource)) {
          return
        }
        const sourceLocation = this.parseResource(sourceResource)
        const targetLocation = this.parseResource(targetResource)
        if (sourceLocation.rootId !== targetLocation.rootId) {
          throw this.fileSystemError(
            'NoPermissions',
            'Google Drive items cannot be moved between connected workspaces.',
          )
        }
        if (
          sourceLocation.segments.length === 0 ||
          targetLocation.segments.length === 0
        ) {
          throw this.fileSystemError(
            'NoPermissions',
            'The Google Drive workspace root cannot be modified.',
          )
        }

        const sourceParent = await this.resolveSegments(
          sourceLocation.rootId,
          sourceLocation.segments.slice(0, -1),
        )
        const sourceName = sourceLocation.segments.at(-1)
        const sourceMatches = await this.findChildrenByVirtualName(
          sourceParent.id,
          sourceName,
        )
        this.assertNoDuplicates(sourceMatches, sourceName)
        const source = sourceMatches[0]
        if (!source) {
          throw this.fileSystemError(
            'FileNotFound',
            `Google Drive item not found: ${sourceName}`,
          )
        }
        if (
          source.mimeType === FOLDER_MIME_TYPE &&
          this.isWithinPath(sourceLocation.segments, targetLocation.segments.slice(0, -1))
        ) {
          throw this.fileSystemError(
            'NoPermissions',
            'A Google Drive folder cannot be moved inside itself.',
          )
        }

        const targetParent = await this.resolveSegments(
          targetLocation.rootId,
          targetLocation.segments.slice(0, -1),
        )
        if (targetParent.mimeType !== FOLDER_MIME_TYPE) {
          throw this.fileSystemError(
            'FileNotADirectory',
            `“${targetParent.name}” is not a Google Drive folder.`,
          )
        }
        const targetName = targetLocation.segments.at(-1)
        const targetMatches = await this.findChildrenByVirtualName(
          targetParent.id,
          targetName,
        )
        this.assertNoDuplicates(targetMatches, targetName)
        const existingTarget = targetMatches[0]
        if (existingTarget && existingTarget.id !== source.id) {
          if (!options?.overwrite) {
            throw this.fileSystemError(
              'FileExists',
              `A Google Drive item named “${targetName}” already exists.`,
            )
          }
          await this.apiClient.deleteFile(existingTarget.id)
        }

        const parentChanged = sourceParent.id !== targetParent.id
        await this.apiClient.updateFileMetadata(
          source.id,
          { name: this.driveName(targetName, source) },
          {
            ...(parentChanged ? { addParents: targetParent.id } : {}),
            ...(parentChanged ? { removeParents: sourceParent.id } : {}),
          },
        )
        this.fireChanges([
          { type: this.vscode.FileChangeType.Deleted, uri: sourceResource },
          { type: this.vscode.FileChangeType.Created, uri: targetResource },
        ])
      },
      targetResource,
    )
  }

  dispose() {
    this.watchers.clear()
    this.watchListeners.clear()
    this.changeEmitter.dispose()
  }

  async resolveResource(resource) {
    const location = this.parseResource(resource)
    return this.resolveSegments(location.rootId, location.segments)
  }

  async resolveSegments(rootId, segments) {
    let current = await this.apiClient.getFile(rootId)
    for (const segment of segments) {
      if (current.mimeType !== FOLDER_MIME_TYPE) {
        throw this.fileSystemError(
          'FileNotADirectory',
          `“${current.name}” is not a Google Drive folder.`,
        )
      }
      const matches = await this.findChildrenByVirtualName(current.id, segment)
      this.assertNoDuplicates(matches, segment)
      if (matches.length === 0) {
        throw this.fileSystemError(
          'FileNotFound',
          `Google Drive item not found: ${segment}`,
        )
      }
      current = matches[0]
    }
    return current
  }

  async resolveParent(resource) {
    const location = this.parseResource(resource)
    const name = location.segments.at(-1)
    if (!name) {
      throw this.fileSystemError(
        'NoPermissions',
        'The Google Drive workspace root cannot be modified.',
      )
    }
    const parent = await this.resolveSegments(
      location.rootId,
      location.segments.slice(0, -1),
    )
    if (parent.mimeType !== FOLDER_MIME_TYPE) {
      throw this.fileSystemError(
        'FileNotADirectory',
        `“${parent.name}” is not a Google Drive folder.`,
      )
    }
    return { parent, name }
  }

  parseResource(resource) {
    const pathSegments = this.resourcePath(resource).split('/').filter(Boolean)
    if (
      resource?.scheme !== GOOGLE_DRIVE_SCHEME ||
      resource?.authority !== GOOGLE_DRIVE_AUTHORITY ||
      pathSegments.length < 2
    ) {
      throw this.fileSystemError(
        'FileNotFound',
        `Invalid Google Drive URI: ${this.resourceKey(resource)}`,
      )
    }
    return {
      rootId: pathSegments[0],
      // The second segment is the mounted root's display name.
      segments: pathSegments.slice(2),
    }
  }

  async findChildrenByVirtualName(parentId, name) {
    return (await this.apiClient.listChildren(parentId)).filter(
      (file) => this.virtualName(file.name, file.mimeType) === name,
    )
  }

  assertNoDuplicates(matches, name) {
    if (matches.length > 1) {
      throw this.fileSystemError(
        'Unavailable',
        `Google Drive contains multiple items named “${name}” in the same folder.`,
      )
    }
  }

  isSupportedEntry(file) {
    return (
      file.mimeType !== SHORTCUT_MIME_TYPE &&
      (!file.mimeType.startsWith(GOOGLE_MIME_PREFIX) ||
        file.mimeType === FOLDER_MIME_TYPE ||
        Boolean(EXPORT_FORMATS[file.mimeType]))
    )
  }

  toFileStat(file) {
    return {
      type: this.fileType(file),
      ctime: this.timestamp(file.createdTime),
      mtime: this.timestamp(file.modifiedTime),
      size: Number(file.size ?? 0),
    }
  }

  fileType(file) {
    return file.mimeType === FOLDER_MIME_TYPE
      ? this.vscode.FileType.Directory
      : this.vscode.FileType.File
  }

  virtualName(name, mimeType) {
    let result = String(name ?? '').replace(/\//g, '∕')
    const extension = EXPORT_FORMATS[mimeType]?.extension
    if (extension && !result.toLowerCase().endsWith(extension)) {
      result += extension
    }
    if (!result || result === '.' || result === '..') {
      return `_${result || 'untitled'}`
    }
    return result
  }

  driveName(virtualName, file) {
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

  exportFormat(mimeType) {
    return EXPORT_FORMATS[mimeType]
  }

  contentType(name) {
    const lowerName = name.toLowerCase()
    if (lowerName.endsWith('.json')) return 'application/json; charset=UTF-8'
    if (lowerName.endsWith('.html') || lowerName.endsWith('.htm')) {
      return 'text/html; charset=UTF-8'
    }
    if (lowerName.endsWith('.csv')) return 'text/csv; charset=UTF-8'
    return 'text/plain; charset=UTF-8'
  }

  timestamp(value) {
    const timestamp = value ? Date.parse(value) : 0
    return Number.isFinite(timestamp) ? timestamp : 0
  }

  isWithinPath(parent, candidate) {
    return (
      candidate.length >= parent.length &&
      parent.every((segment, index) => candidate[index] === segment)
    )
  }

  fireChange(type, uri) {
    this.fireChanges([{ type, uri }])
  }

  fireChanges(changes) {
    this.changeEmitter.fire(changes)
  }

  fireWatchChange(change) {
    for (const listener of [...this.watchListeners]) listener(change)
  }

  resourcePath(resource) {
    const path =
      typeof resource?.path === 'string' ? resource.path : resource?.path?.toString()
    return String(path ?? '')
  }

  withPath(resource, path) {
    if (typeof resource?.with === 'function') return resource.with({ path })
    return {
      ...resource,
      path,
      toString: () =>
        `${resource.scheme}://${resource.authority}${encodeURI(path).replaceAll('#', '%23').replaceAll('?', '%3F')}`,
    }
  }

  async withFileSystemErrors(resource, action, secondaryResource) {
    try {
      return await action()
    } catch (error) {
      if (error && typeof error === 'object' && this.fileSystemErrors.has(error)) {
        throw error
      }
      throw this.mapProviderError(error, secondaryResource ?? resource)
    }
  }

  mapProviderError(error, resource) {
    const code = error instanceof GoogleDriveApiError ? error.code : error?.code
    const errorKind = {
      'not-found': 'FileNotFound',
      'already-exists': 'FileExists',
      'authentication-required': 'NoPermissions',
      'authentication-expired': 'NoPermissions',
      'authorization-denied': 'NoPermissions',
      'permission-denied': 'NoPermissions',
      'read-only': 'NoPermissions',
      'rate-limited': 'Unavailable',
      'quota-exceeded': 'Unavailable',
      offline: 'Unavailable',
      'temporarily-unavailable': 'Unavailable',
      'provider-unavailable': 'Unavailable',
      'revision-mismatch': 'Unavailable',
    }[code]
    if (!errorKind) {
      return this.fileSystemError(
        'Unavailable',
        error instanceof Error
          ? error.message
          : `Google Drive operation failed for ${this.resourceKey(resource)}.`,
        error,
      )
    }
    return this.fileSystemError(
      errorKind,
      error instanceof Error ? error.message : String(error),
      error,
    )
  }

  fileSystemError(kind, message, cause) {
    const factory = this.vscode.FileSystemError?.[kind]
    const error = factory
      ? factory(message)
      : Object.assign(new Error(message), { code: kind })
    if (error && typeof error === 'object') {
      this.fileSystemErrors.add(error)
      if (cause !== undefined && error.cause === undefined) {
        error.cause = cause
      }
    }
    return error
  }

  resourceKey(resource) {
    if (typeof resource?.toString === 'function') {
      return resource.toString()
    }
    return String(resource)
  }
}

module.exports = {
  EXPORT_FORMATS,
  GOOGLE_DRIVE_AUTHORITY,
  GOOGLE_DRIVE_SCHEME,
  GoogleDriveFileSystemProvider,
}
