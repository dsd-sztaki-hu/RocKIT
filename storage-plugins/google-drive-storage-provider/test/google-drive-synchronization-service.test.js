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
  GoogleDriveFileSystemProvider,
} = require('../src/google-drive-file-system-provider')
const {
  GoogleDriveSynchronizationService,
  isCanonicalBase64,
} = require('../src/google-drive-synchronization-service')

const ROOT = {
  providerId: 'google-drive',
  accountId: 'account-1',
  rootId: 'root-1',
}

class EventEmitter {
  constructor() {
    this.event = () => ({ dispose() {} })
  }
  fire() {}
  dispose() {}
}

const vscode = {
  EventEmitter,
  FileType: { File: 1, Directory: 2 },
  FileChangeType: { Changed: 1, Created: 2, Deleted: 3 },
  FileSystemError: Object.fromEntries(
    [
      'FileNotFound',
      'FileExists',
      'FileNotADirectory',
      'FileIsADirectory',
      'NoPermissions',
      'Unavailable',
    ].map((code) => [code, (message) => Object.assign(new Error(message), { code })]),
  ),
}

class MemoryApi {
  constructor() {
    this.files = new Map()
    this.contents = new Map()
    this.revisions = new Map()
    this.calls = []
    this.add({
      id: 'root-1',
      name: 'Workspace',
      mimeType: FOLDER_MIME_TYPE,
      driveId: 'shared-drive-1',
      version: '1',
    })
    this.add({
      id: 'folder-1',
      name: 'data',
      mimeType: FOLDER_MIME_TYPE,
      parents: ['root-1'],
      version: '1',
    })
    this.add({
      id: 'metadata-1',
      name: 'ro-crate-metadata.json',
      mimeType: 'application/json',
      parents: ['root-1'],
      size: '7',
      version: '1',
      headRevisionId: 'head-1',
      md5Checksum: 'md5-1',
      modifiedTime: '2026-11-12T10:00:00Z',
    })
    this.contents.set('metadata-1', new TextEncoder().encode('{"v":1}'))
    this.revisions.set('metadata-1:head-1', new TextEncoder().encode('{"v":1}'))
    this.add({
      id: 'nested-1',
      name: 'nested.csv',
      mimeType: 'text/csv',
      parents: ['folder-1'],
      version: '1',
    })
    this.add({
      id: 'deleted-1',
      name: 'old.txt',
      mimeType: 'text/plain',
      parents: ['root-1'],
      version: '1',
    })
    this.add({
      id: 'native-1',
      name: 'Document',
      mimeType: 'application/vnd.google-apps.document',
      parents: ['root-1'],
      version: '1',
      modifiedTime: '2026-11-12T10:00:00Z',
    })
  }

  add(file) {
    this.files.set(file.id, { parents: [], capabilities: {}, ...file })
  }

  copy(file) {
    return { ...file, parents: [...(file.parents ?? [])] }
  }

  async getFile(fileId) {
    this.calls.push(['getFile', fileId])
    const file = this.files.get(fileId)
    if (!file) throw new GoogleDriveApiError('not-found', `Missing ${fileId}`)
    return this.copy(file)
  }

  async listChildren(parentId) {
    this.calls.push(['listChildren', parentId])
    return [...this.files.values()]
      .filter((file) => file.parents.includes(parentId) && !file.trashed)
      .map((file) => this.copy(file))
  }

  async updateFileContent(fileId, mimeType, content) {
    this.calls.push(['updateFileContent', fileId, mimeType])
    const file = this.files.get(fileId)
    this.revisions.set(
      `${fileId}:${file.headRevisionId}`,
      this.contents.get(fileId)?.slice() ?? new Uint8Array(),
    )
    file.version = String(Number(file.version) + 1)
    file.headRevisionId = `head-${file.version}`
    file.md5Checksum = `md5-${file.version}`
    file.modifiedTime = `2026-11-12T10:00:0${file.version}Z`
    file.size = String(content.byteLength)
    this.contents.set(fileId, content.slice())
    return this.copy(file)
  }

  async downloadFile(fileId) {
    this.calls.push(['downloadFile', fileId])
    return this.contents.get(fileId)?.slice() ?? new Uint8Array()
  }

  async downloadRevision(fileId, revisionId) {
    this.calls.push(['downloadRevision', fileId, revisionId])
    return this.revisions.get(`${fileId}:${revisionId}`)?.slice() ?? new Uint8Array()
  }

  async exportFile(fileId, mimeType) {
    this.calls.push(['exportFile', fileId, mimeType])
    return new TextEncoder().encode(`export:${fileId}`)
  }
}

class MemoryChangeSource {
  constructor() {
    this.pages = []
    this.start = 0
    this.calls = []
  }

  async getStartCursor(driveId) {
    this.start += 1
    this.calls.push(['getStartCursor', driveId])
    return `drive-start-${this.start}`
  }

  async getChanges(cursor, driveId) {
    this.calls.push(['getChanges', cursor, driveId])
    const page = this.pages.shift()
    if (page instanceof Error) throw page
    return page ?? { changes: [], cursor: `${cursor}-next` }
  }
}

function createService(now = () => 1_794_480_000_000) {
  const api = new MemoryApi()
  const fileSystem = new GoogleDriveFileSystemProvider(vscode, api)
  const changes = new MemoryChangeSource()
  const service = new GoogleDriveSynchronizationService(api, fileSystem, changes, {
    now,
    accountId: 'account-1',
  })
  return { api, changes, fileSystem, service }
}

describe('Google Drive synchronization service', () => {
  test('tracks a single file root and ignores changes to its siblings', async () => {
    const { api, changes, service } = createService()
    const root = { ...ROOT, rootId: 'metadata-1' }
    const baseline = await service.getChanges({ root })
    assert.deepEqual(baseline.changes, [])
    const file = api.files.get('metadata-1')
    file.version = '2'
    file.modifiedTime = '2026-11-12T10:00:02Z'
    const sibling = api.files.get('nested-1')
    sibling.version = '2'
    changes.pages.push({
      changes: [
        { fileId: file.id, file: api.copy(file) },
        { fileId: sibling.id, file: api.copy(sibling) },
      ],
      cursor: 'next',
    })
    const result = await service.getChanges({ root, cursor: baseline.nextCursor })
    assert.deepEqual(result.changes.map((change) => [change.kind, change.identity.path]),
      [['modified', '/']])
  })

  test('resolves URI, path, and file-ID locators to the same stable identity', async () => {
    const { service } = createService()
    const byPath = await service.resolveResource({
      root: ROOT,
      path: '/ro-crate-metadata.json',
    })
    const byUri = await service.resolveResource({
      uri: 'gdrive://drive/root-1/Workspace/ro-crate-metadata.json',
    })
    const byId = await service.resolveResource({
      root: ROOT,
      fileId: 'metadata-1',
    })

    assert.deepEqual(byUri, byPath)
    assert.deepEqual(byId, byPath)
    assert.equal(byPath.kind, 'file')
    assert.equal(byPath.name, 'ro-crate-metadata.json')
    assert.equal(byPath.parentFileId, 'root-1')
    assert.equal(byPath.size, 7)
    assert.deepEqual(
      {
        providerId: byPath.identity.providerId,
        accountId: byPath.identity.accountId,
        rootId: byPath.identity.rootId,
        fileId: byPath.identity.fileId,
        path: byPath.identity.path,
        modifiedAt: byPath.identity.modifiedAt,
      },
      {
        providerId: 'google-drive',
        accountId: 'account-1',
        rootId: 'root-1',
        fileId: 'metadata-1',
        path: '/ro-crate-metadata.json',
        modifiedAt: Date.parse('2026-11-12T10:00:00Z'),
      },
    )
    assert.match(byPath.identity.revision, /^drive:/)
  })

  test('writes only the expected revision and returns the new observation', async () => {
    const { api, service } = createService()
    const before = await service.resolveResource({
      root: ROOT,
      fileId: 'metadata-1',
    })
    const content = Buffer.from('{"v":2}').toString('base64')

    const written = await service.writeFile({
      resource: { ...ROOT, fileId: 'metadata-1' },
      expectedRevision: before.identity.revision,
      contentBase64: content,
    })

    assert.equal(written.identity.fileId, 'metadata-1')
    assert.equal(written.identity.path, '/ro-crate-metadata.json')
    assert.notEqual(written.identity.revision, before.identity.revision)
    assert.equal(new TextDecoder().decode(api.contents.get('metadata-1')), '{"v":2}')
    await assert.rejects(
      service.writeFile({
        resource: { ...ROOT, fileId: 'metadata-1' },
        expectedRevision: before.identity.revision,
        contentBase64: content,
      }),
      (error) => {
        assert.equal(error.code, 'revision-mismatch')
        assert.equal(error.details.expectedRevision, before.identity.revision)
        assert.equal(error.details.currentRevision, written.identity.revision)
        return true
      },
    )
  })

  test('validates base64 and rejects folders and Google-native binary replacement', async () => {
    const { service } = createService()
    const metadata = await service.resolveResource({
      root: ROOT,
      fileId: 'metadata-1',
    })
    const folder = await service.resolveResource({
      root: ROOT,
      fileId: 'folder-1',
    })
    const native = await service.resolveResource({
      root: ROOT,
      fileId: 'native-1',
    })

    await assert.rejects(
      service.writeFile({
        resource: { ...ROOT, fileId: 'metadata-1' },
        expectedRevision: metadata.identity.revision,
        contentBase64: '***',
      }),
      { code: 'invalid-request' },
    )
    await assert.rejects(
      service.writeFile({
        resource: { ...ROOT, fileId: 'folder-1' },
        expectedRevision: folder.identity.revision,
        contentBase64: '',
      }),
      { code: 'invalid-request' },
    )
    await assert.rejects(
      service.writeFile({
        resource: { ...ROOT, fileId: 'native-1' },
        expectedRevision: native.identity.revision,
        contentBase64: '',
      }),
      { code: 'read-only' },
    )
    assert.equal(isCanonicalBase64(''), true)
    assert.equal(isCanonicalBase64('YQ=='), true)
    assert.equal(isCanonicalBase64('YQ='), false)
  })

  test('reads current and historical binary revisions where Drive supports them', async () => {
    const { api, service } = createService()
    const before = await service.resolveResource({
      root: ROOT,
      fileId: 'metadata-1',
    })
    assert.equal(
      new TextDecoder().decode(
        await service.readRevision(
          { ...ROOT, fileId: 'metadata-1' },
          before.identity.revision,
        ),
      ),
      '{"v":1}',
    )
    await service.writeFile({
      resource: { ...ROOT, fileId: 'metadata-1' },
      expectedRevision: before.identity.revision,
      contentBase64: Buffer.from('{"v":2}').toString('base64'),
    })
    assert.equal(
      new TextDecoder().decode(
        await service.readRevision(
          { ...ROOT, fileId: 'metadata-1' },
          before.identity.revision,
        ),
      ),
      '{"v":1}',
    )
    assert.deepEqual(api.calls.at(-1), ['downloadRevision', 'metadata-1', 'head-1'])

    const native = await service.resolveResource({
      root: ROOT,
      fileId: 'native-1',
    })
    api.files.get('native-1').version = '2'
    await assert.rejects(
      service.readRevision({ ...ROOT, fileId: 'native-1' }, native.identity.revision),
      { code: 'unsupported' },
    )
  })

  test('establishes a baseline then reports created, modified, deleted, renamed, and moved identities', async () => {
    const { api, changes, service } = createService()
    const baseline = await service.getChanges({ root: ROOT })
    assert.deepEqual(baseline.changes, [])
    assert.equal(baseline.checkedAt, 1_794_480_000_000)

    const metadata = api.files.get('metadata-1')
    metadata.name = 'metadata.json'
    metadata.version = '2'
    metadata.modifiedTime = '2026-11-12T10:00:02Z'
    const nested = api.files.get('nested-1')
    nested.parents = ['root-1']
    nested.version = '2'
    const deleted = api.files.get('deleted-1')
    deleted.trashed = true
    const native = api.files.get('native-1')
    native.version = '2'
    native.modifiedTime = '2026-11-12T10:00:02Z'
    const created = {
      id: 'created-1',
      name: 'new.txt',
      mimeType: 'text/plain',
      parents: ['root-1'],
      version: '1',
    }
    api.add(created)
    changes.pages.push({
      changes: [
        { fileId: metadata.id, file: api.copy(metadata) },
        { fileId: nested.id, file: api.copy(nested) },
        { fileId: deleted.id, removed: true },
        { fileId: native.id, file: api.copy(native) },
        { fileId: created.id, file: api.copy(created) },
      ],
      cursor: 'drive-start-2',
    })

    const first = await service.getChanges({
      root: ROOT,
      cursor: baseline.nextCursor,
      pageSize: 2,
    })
    assert.equal(first.hasMore, true)
    assert.deepEqual(
      first.changes.map((change) => change.kind),
      ['renamed', 'moved'],
    )
    assert.equal(first.changes[0].previousPath, '/ro-crate-metadata.json')
    assert.equal(first.changes[0].identity.path, '/metadata.json')
    assert.equal(first.changes[1].previousPath, '/data/nested.csv')
    assert.equal(first.changes[1].identity.path, '/nested.csv')

    const retried = await service.getChanges({
      root: ROOT,
      cursor: baseline.nextCursor,
      pageSize: 2,
    })
    assert.deepEqual(retried, first)
    assert.equal(changes.calls.filter(([name]) => name === 'getChanges').length, 1)

    const second = await service.getChanges({
      root: ROOT,
      cursor: first.nextCursor,
      pageSize: 2,
    })
    assert.equal(second.hasMore, true)
    assert.deepEqual(
      second.changes.map((change) => change.kind),
      ['deleted', 'modified'],
    )
    const third = await service.getChanges({
      root: ROOT,
      cursor: second.nextCursor,
      pageSize: 2,
    })
    assert.equal(third.hasMore, undefined)
    assert.deepEqual(
      third.changes.map((change) => change.kind),
      ['created'],
    )
    assert.equal(third.changes[0].identity.fileId, 'created-1')
  })

  test('rebases descendant identities when a folder moves', async () => {
    const { api, changes, service } = createService()
    const baseline = await service.getChanges({ root: ROOT })
    const folder = api.files.get('folder-1')
    folder.name = 'renamed-data'
    folder.version = '2'
    changes.pages.push({
      changes: [{ fileId: folder.id, file: api.copy(folder) }],
      cursor: 'drive-next',
    })

    const page = await service.getChanges({
      root: ROOT,
      cursor: baseline.nextCursor,
    })
    assert.deepEqual(
      page.changes.map(({ kind, identity, previousPath }) => ({
        kind,
        fileId: identity.fileId,
        path: identity.path,
        previousPath,
      })),
      [
        {
          kind: 'renamed',
          fileId: 'folder-1',
          path: '/renamed-data',
          previousPath: '/data',
        },
        {
          kind: 'moved',
          fileId: 'nested-1',
          path: '/renamed-data/nested.csv',
          previousPath: '/data/nested.csv',
        },
      ],
    )
  })

  test('adds a moved-in folder subtree even when Drive reports only its parent change', async () => {
    const { api, changes, service } = createService()
    const baseline = await service.getChanges({ root: ROOT })
    api.add({
      id: 'incoming-folder',
      name: 'incoming',
      mimeType: FOLDER_MIME_TYPE,
      parents: ['root-1'],
      version: '1',
    })
    api.add({
      id: 'incoming-child',
      name: 'child.txt',
      mimeType: 'text/plain',
      parents: ['incoming-folder'],
      version: '1',
    })
    changes.pages.push({
      changes: [
        {
          fileId: 'incoming-folder',
          file: api.copy(api.files.get('incoming-folder')),
        },
      ],
      cursor: 'drive-next',
    })

    const page = await service.getChanges({
      root: ROOT,
      cursor: baseline.nextCursor,
    })
    assert.deepEqual(
      page.changes.map(({ kind, identity }) => [kind, identity.path]),
      [
        ['created', '/incoming'],
        ['created', '/incoming/child.txt'],
      ],
    )
  })

  test('does not echo a successful expected-revision write as a remote modification', async () => {
    const { api, changes, service } = createService()
    const baseline = await service.getChanges({ root: ROOT })
    const resource = await service.resolveResource({
      root: ROOT,
      fileId: 'metadata-1',
    })
    await service.writeFile({
      resource: { ...ROOT, fileId: 'metadata-1' },
      expectedRevision: resource.identity.revision,
      contentBase64: Buffer.from('{"v":2}').toString('base64'),
    })
    changes.pages.push({
      changes: [
        {
          fileId: 'metadata-1',
          file: api.copy(api.files.get('metadata-1')),
        },
      ],
      cursor: 'drive-next',
    })

    const page = await service.getChanges({
      root: ROOT,
      cursor: baseline.nextCursor,
    })
    assert.deepEqual(page.changes, [])
  })

  test('requests a baseline reset for unknown or expired cursor state', async () => {
    const first = createService()
    const baseline = await first.service.getChanges({ root: ROOT })
    const restarted = createService()
    const reset = await restarted.service.getChanges({
      root: ROOT,
      cursor: baseline.nextCursor,
    })
    assert.equal(reset.resetRequired, true)
    assert.match(reset.nextCursor, /^gdrive:/)

    const expired = new GoogleDriveApiError('internal', 'Change token expired.', {
      details: { httpStatus: 410 },
    })
    restarted.changes.pages.push(expired)
    const resetAgain = await restarted.service.getChanges({
      root: ROOT,
      cursor: reset.nextCursor,
    })
    assert.equal(resetAgain.resetRequired, true)
  })

  test('serializes and restores the cursor snapshot across plugin restarts', async () => {
    const first = createService()
    const baseline = await first.service.getChanges({ root: ROOT })
    const persisted = first.service.exportRootState(ROOT)
    const restarted = createService()

    assert.equal(restarted.service.restoreRootState(persisted), true)
    restarted.api.files.get('metadata-1').version = '2'
    restarted.api.files.get('metadata-1').modifiedTime = '2026-11-12T12:00:00Z'
    restarted.changes.pages.push({
      changes: [
        {
          fileId: 'metadata-1',
          file: restarted.api.copy(restarted.api.files.get('metadata-1')),
        },
      ],
      cursor: 'drive-next',
    })

    const page = await restarted.service.getChanges({
      root: ROOT,
      cursor: baseline.nextCursor,
    })
    assert.equal(page.resetRequired, undefined)
    assert.equal(page.changes[0].kind, 'modified')
    assert.equal(page.changes[0].identity.fileId, 'metadata-1')
    assert.equal(restarted.service.restoreRootState({ version: 1 }), false)
  })

  test('rejects invalid scope, locators, cursors, and page sizes', async () => {
    const { service } = createService()
    await assert.rejects(
      service.resolveResource({
        root: { ...ROOT, providerId: 'other-provider' },
        path: '/',
      }),
      { code: 'invalid-request' },
    )
    await assert.rejects(
      service.resolveResource({
        root: ROOT,
        path: '/',
        fileId: 'root-1',
      }),
      { code: 'invalid-request' },
    )
    await assert.rejects(service.getChanges({ root: ROOT, cursor: 'invalid' }), {
      code: 'invalid-request',
    })
    await assert.rejects(service.getChanges({ root: ROOT, pageSize: 0 }), {
      code: 'invalid-request',
    })
  })
})
