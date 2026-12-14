// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const assert = require('node:assert/strict')

const {
  FOLDER_MIME_TYPE,
  GoogleDriveApiError,
} = require('../src/google-drive-api-client')
const {
  EXPORT_FORMATS,
  GoogleDriveFileSystemProvider,
} = require('../src/google-drive-file-system-provider')

const GOOGLE_DOCUMENT = 'application/vnd.google-apps.document'

class EventEmitter {
  constructor() {
    this.listeners = new Set()
    this.event = (listener) => {
      this.listeners.add(listener)
      return { dispose: () => this.listeners.delete(listener) }
    }
  }

  fire(value) {
    for (const listener of this.listeners) listener(value)
  }

  dispose() {
    this.listeners.clear()
  }
}

function fileSystemError(code) {
  return (message) => Object.assign(new Error(message), { code })
}

const vscode = {
  EventEmitter,
  FileType: { File: 1, Directory: 2 },
  FileChangeType: { Changed: 1, Created: 2, Deleted: 3 },
  FileSystemError: {
    FileNotFound: fileSystemError('FileNotFound'),
    FileExists: fileSystemError('FileExists'),
    FileNotADirectory: fileSystemError('FileNotADirectory'),
    FileIsADirectory: fileSystemError('FileIsADirectory'),
    NoPermissions: fileSystemError('NoPermissions'),
    Unavailable: fileSystemError('Unavailable'),
  },
}

function uri(path, rootId = 'root-1') {
  const value = `gdrive://drive/${rootId}/Workspace${path}`
  return {
    scheme: 'gdrive',
    authority: 'drive',
    path: `/${rootId}/Workspace${path}`,
    toString: () => value,
  }
}

class MemoryDriveApi {
  constructor() {
    this.files = new Map()
    this.content = new Map()
    this.calls = []
    this.sequence = 0
    this.add({
      id: 'root-1',
      name: 'Workspace',
      mimeType: FOLDER_MIME_TYPE,
      createdTime: '2026-11-01T10:00:00Z',
      modifiedTime: '2026-11-02T11:00:00Z',
    })
    this.add({
      id: 'folder-1',
      name: 'docs',
      mimeType: FOLDER_MIME_TYPE,
      parents: ['root-1'],
    })
    this.add({
      id: 'file-1',
      name: 'report.txt',
      mimeType: 'text/plain',
      parents: ['root-1'],
      size: '6',
      createdTime: '2026-11-03T10:00:00Z',
      modifiedTime: '2026-11-04T11:00:00Z',
    })
    this.content.set('file-1', new TextEncoder().encode('report'))
    this.add({
      id: 'doc-1',
      name: 'Plan',
      mimeType: GOOGLE_DOCUMENT,
      parents: ['root-1'],
    })
    this.add({
      id: 'shortcut-1',
      name: 'Shortcut',
      mimeType: 'application/vnd.google-apps.shortcut',
      parents: ['root-1'],
    })
    this.add({
      id: 'form-1',
      name: 'Form',
      mimeType: 'application/vnd.google-apps.form',
      parents: ['root-1'],
    })
    this.add({
      id: 'nested-1',
      name: 'inside.txt',
      mimeType: 'text/plain',
      parents: ['folder-1'],
    })
  }

  add(file) {
    this.files.set(file.id, { parents: [], capabilities: {}, ...file })
  }

  async getFile(id) {
    this.calls.push(['getFile', id])
    const file = this.files.get(id)
    if (!file) throw new GoogleDriveApiError('not-found', `Missing ${id}`)
    return { ...file, parents: [...file.parents] }
  }

  async listChildren(parentId) {
    this.calls.push(['listChildren', parentId])
    return [...this.files.values()]
      .filter((file) => file.parents.includes(parentId))
      .map((file) => ({ ...file, parents: [...file.parents] }))
  }

  async downloadFile(id) {
    this.calls.push(['downloadFile', id])
    return this.content.get(id)?.slice() ?? new Uint8Array()
  }

  async exportFile(id, mimeType) {
    this.calls.push(['exportFile', id, mimeType])
    return new TextEncoder().encode(`exported:${id}`)
  }

  async createFolder(parentId, name) {
    const file = {
      id: `created-folder-${++this.sequence}`,
      name,
      mimeType: FOLDER_MIME_TYPE,
      parents: [parentId],
    }
    this.add(file)
    this.calls.push(['createFolder', parentId, name])
    return file
  }

  async createFile(parentId, name, mimeType, content) {
    const file = {
      id: `created-file-${++this.sequence}`,
      name,
      mimeType,
      parents: [parentId],
      size: String(content.byteLength),
    }
    this.add(file)
    this.content.set(file.id, content.slice())
    this.calls.push(['createFile', parentId, name, mimeType])
    return file
  }

  async updateFileContent(id, mimeType, content) {
    this.calls.push(['updateFileContent', id, mimeType])
    this.content.set(id, content.slice())
    const file = this.files.get(id)
    file.mimeType = mimeType
    file.size = String(content.byteLength)
    return file
  }

  async updateFileMetadata(id, metadata, options) {
    this.calls.push(['updateFileMetadata', id, metadata, options])
    const file = this.files.get(id)
    Object.assign(file, metadata)
    if (options.addParents) {
      file.parents = file.parents.filter((parent) => parent !== options.removeParents)
      if (!file.parents.includes(options.addParents))
        file.parents.push(options.addParents)
    }
    return file
  }

  async deleteFile(id) {
    this.calls.push(['deleteFile', id])
    this.files.delete(id)
    this.content.delete(id)
  }
}

function createProvider() {
  const api = new MemoryDriveApi()
  const provider = new GoogleDriveFileSystemProvider(vscode, api)
  const events = []
  provider.onDidChangeFile((changes) => events.push(...changes))
  return { api, provider, events }
}

describe('Google Drive filesystem provider', () => {
  test('stats resources and lists only supported entries with virtual export names', async () => {
    const { provider } = createProvider()

    assert.deepEqual(await provider.stat(uri('')), {
      type: vscode.FileType.Directory,
      ctime: Date.parse('2026-11-01T10:00:00Z'),
      mtime: Date.parse('2026-11-02T11:00:00Z'),
      size: 0,
    })
    assert.deepEqual(await provider.stat(uri('/report.txt')), {
      type: vscode.FileType.File,
      ctime: Date.parse('2026-11-03T10:00:00Z'),
      mtime: Date.parse('2026-11-04T11:00:00Z'),
      size: 6,
    })
    assert.deepEqual(await provider.readDirectory(uri('')), [
      ['docs', vscode.FileType.Directory],
      ['Plan.docx', vscode.FileType.File],
      ['report.txt', vscode.FileType.File],
    ])
  })

  test('downloads ordinary files and exports supported Google-native files', async () => {
    const { api, provider } = createProvider()

    assert.equal(
      new TextDecoder().decode(await provider.readFile(uri('/report.txt'))),
      'report',
    )
    assert.equal(
      new TextDecoder().decode(await provider.readFile(uri('/Plan.docx'))),
      'exported:doc-1',
    )
    assert.deepEqual(api.calls.at(-1), [
      'exportFile',
      'doc-1',
      EXPORT_FORMATS[GOOGLE_DOCUMENT].mimeType,
    ])
  })

  test('honors create and overwrite flags and emits file changes', async () => {
    const { api, provider, events } = createProvider()
    const updated = new TextEncoder().encode('updated')

    await assert.rejects(
      provider.writeFile(uri('/report.txt'), updated, {
        create: true,
        overwrite: false,
      }),
      { code: 'FileExists' },
    )
    await provider.writeFile(uri('/report.txt'), updated, {
      create: true,
      overwrite: true,
    })
    await assert.rejects(
      provider.writeFile(uri('/missing.txt'), updated, {
        create: false,
        overwrite: true,
      }),
      { code: 'FileNotFound' },
    )
    await provider.writeFile(uri('/created.csv'), updated, {
      create: true,
      overwrite: false,
    })

    assert.equal(new TextDecoder().decode(api.content.get('file-1')), 'updated')
    assert.ok([...api.files.values()].some((file) => file.name === 'created.csv'))
    assert.deepEqual(
      events.map(({ type, uri: changed }) => [type, changed.toString()]),
      [
        [vscode.FileChangeType.Changed, uri('/report.txt').toString()],
        [vscode.FileChangeType.Created, uri('/created.csv').toString()],
      ],
    )
  })

  test('creates directories idempotently and rejects a colliding file', async () => {
    const { api, provider, events } = createProvider()

    await provider.createDirectory(uri('/results'))
    await provider.createDirectory(uri('/results'))
    await assert.rejects(provider.createDirectory(uri('/report.txt')), {
      code: 'FileExists',
    })

    assert.equal(
      api.calls.filter(([operation]) => operation === 'createFolder').length,
      1,
    )
    assert.equal(events.length, 1)
    assert.equal(events[0].type, vscode.FileChangeType.Created)
  })

  test('requires recursive deletion for non-empty directories and protects the root', async () => {
    const { api, provider, events } = createProvider()

    await assert.rejects(provider.delete(uri('/docs'), { recursive: false }), {
      code: 'NoPermissions',
    })
    await provider.delete(uri('/docs'), { recursive: true })
    await assert.rejects(provider.delete(uri(''), { recursive: true }), {
      code: 'NoPermissions',
    })

    assert.equal(api.files.has('folder-1'), false)
    assert.equal(events[0].type, vscode.FileChangeType.Deleted)
  })

  test('renames and moves files, strips native export extensions, and reports both paths', async () => {
    const { api, provider, events } = createProvider()

    await provider.rename(uri('/report.txt'), uri('/docs/renamed.txt'), {
      overwrite: false,
    })
    await provider.rename(uri('/Plan.docx'), uri('/Roadmap.docx'), {
      overwrite: false,
    })

    assert.equal(api.files.get('file-1').name, 'renamed.txt')
    assert.deepEqual(api.files.get('file-1').parents, ['folder-1'])
    assert.equal(api.files.get('doc-1').name, 'Roadmap')
    assert.deepEqual(
      events.map(({ type }) => type),
      [
        vscode.FileChangeType.Deleted,
        vscode.FileChangeType.Created,
        vscode.FileChangeType.Deleted,
        vscode.FileChangeType.Created,
      ],
    )
  })

  test('enforces rename overwrite, workspace, and move-inside-self safeguards', async () => {
    const { provider } = createProvider()

    await assert.rejects(
      provider.rename(uri('/report.txt'), uri('/Plan.docx'), { overwrite: false }),
      { code: 'FileExists' },
    )
    await assert.rejects(
      provider.rename(uri('/report.txt'), uri('/target.txt', 'root-2'), {
        overwrite: false,
      }),
      { code: 'NoPermissions' },
    )
    await assert.rejects(
      provider.rename(uri('/docs'), uri('/docs/child/docs'), { overwrite: false }),
      { code: 'NoPermissions' },
    )
  })

  test('maps provider failures to filesystem errors and retains the API error as cause', async () => {
    const { api, provider } = createProvider()
    const apiError = new GoogleDriveApiError(
      'permission-denied',
      'The app is not authorized to read this file.',
      { details: { googleReasons: ['appNotAuthorizedToFile'] } },
    )
    api.getFile = async () => {
      throw apiError
    }

    await assert.rejects(provider.stat(uri('')), (error) => {
      assert.equal(error.code, 'NoPermissions')
      assert.equal(error.cause, apiError)
      assert.match(error.message, /not authorized/)
      return true
    })
  })

  test.each([
    ['not-found', 'FileNotFound'],
    ['already-exists', 'FileExists'],
    ['authentication-expired', 'NoPermissions'],
    ['permission-denied', 'NoPermissions'],
    ['quota-exceeded', 'Unavailable'],
    ['rate-limited', 'Unavailable'],
    ['offline', 'Unavailable'],
    ['temporarily-unavailable', 'Unavailable'],
    ['revision-mismatch', 'Unavailable'],
  ])('maps provider error %s to filesystem error %s', async (providerCode, expected) => {
    const { api, provider } = createProvider()
    api.getFile = async () => {
      throw new GoogleDriveApiError(providerCode, `Failure: ${providerCode}`)
    }

    await assert.rejects(provider.stat(uri('')), { code: expected })
  })

  test('registers disposable watches and rejects invalid Drive URIs', async () => {
    const { provider } = createProvider()
    const changes = []
    const subscription = provider.onDidChangeWatch((change) => changes.push(change))
    const watcher = provider.watch(uri(''), { recursive: true, excludes: [] })
    assert.equal(provider.watchers.size, 1)
    assert.equal(changes[0].type, 'added')
    assert.equal(changes[0].rootId, 'root-1')
    assert.equal(changes[0].rootPath, '/root-1/Workspace')
    watcher.dispose()
    assert.equal(provider.watchers.size, 0)
    assert.equal(changes[1].type, 'removed')
    subscription.dispose()

    await assert.rejects(
      provider.stat({
        scheme: 'file',
        authority: '',
        path: '/tmp/example',
        toString: () => 'file:///tmp/example',
      }),
      { code: 'FileNotFound' },
    )
  })
})
