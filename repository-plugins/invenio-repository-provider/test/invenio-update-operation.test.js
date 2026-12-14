// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { createHash } = require('node:crypto')
const { InvenioClient } = require('../src/invenio-client')
const { InvenioUpdateOperation } = require('../src/invenio-update-operation')

const checksum = bytes => `md5:${createHash('md5').update(bytes).digest('hex')}`
const crate = { '@graph': [{ '@id': './', '@type': 'Dataset', name: 'Updated data' }] }
const repository = { id: 'repo-1', baseUrl: 'https://repo.example.org', apiKey: 'secret' }
const exportTarget = {
  pid: 'abc12', target: 'https://repo.example.org/uploads/abc12',
  mappingFile: 'invenio-abc12-mapping.json', crosswalkFile: 'arp-invenio', repositoryId: 'repo-1',
}
const repositoryMetadata = {
  title: 'Updated data', publication_date: '2026-12-10', upload_type: 'dataset',
  creators: [{ name: 'Lovelace, Ada' }], keywords: ['new keyword'],
}

function fixture({ published = false, failOn } = {}) {
  const requests = []
  const draft = {
    id: 'abc12', is_published: published,
    metadata: {
      title: 'Old data', publication_date: '2026-12-09',
      resource_type: { id: 'dataset' }, creators: [{ person_or_org: { type: 'organizational', name: 'Old' } }],
      custom_field: 'preserve',
    },
    access: { record: 'restricted', files: 'restricted' }, files: { enabled: true },
    custom_fields: { 'example:field': 'preserve' },
    links: { self_html: exportTarget.target },
  }
  const remoteFiles = { entries: [
    { key: 'unchanged.txt', size: 2, checksum: checksum(new Uint8Array([1, 2])) },
    { key: 'changed.txt', size: 1, checksum: checksum(new Uint8Array([0])) },
    { key: 'removed.txt', size: 1, checksum: checksum(new Uint8Array([0])) },
    { key: 'ro-crate-metadata.json', size: 1, checksum: checksum(new Uint8Array([0])) },
  ] }
  const fetchImpl = jest.fn(async (url, init) => {
    const path = new URL(url).pathname
    requests.push({ path, ...init })
    if (failOn && `${init.method} ${path}` === failOn) {
      return { ok: false, status: 422, text: async () => JSON.stringify({ message: 'invalid metadata' }) }
    }
    const payload = path === '/api/records/abc12'
      ? published ? draft : undefined
      : path === '/api/records/abc12/draft' && init.method === 'GET'
        ? draft
        : path === '/api/records/abc12/draft/files' && init.method === 'GET'
          ? remoteFiles : {}
    if (payload === undefined) return { ok: false, status: 404, text: async () => '' }
    return { ok: true, text: async () => JSON.stringify(payload) }
  })
  const files = new Map([
    ['workspace/ro-crate-metadata.json', new TextEncoder().encode(JSON.stringify(crate))],
    ['workspace/.rockit/export-log.json', new TextEncoder().encode(JSON.stringify([{ ...exportTarget, syncType: 'create' }]))],
  ])
  const vscode = {
    workspace: { workspaceFolders: [{ uri: 'workspace' }], fs: {
      readFile: async uri => {
        if (!files.has(uri)) throw new Error('File not found')
        return files.get(uri)
      },
      createDirectory: async () => {},
      writeFile: async (uri, content) => files.set(uri, content),
    } },
    Uri: { joinPath: (base, ...parts) => [base, ...parts].join('/') },
  }
  const operation = new InvenioUpdateOperation({
    vscode,
    clientFactory: config => new InvenioClient({
      baseUrl: config.baseUrl, token: config.apiKey, fetchImpl,
    }),
    uploadPackage: { prepare: async () => ({ files: [
      { entityId: 'unchanged.txt', filename: 'unchanged.txt', content: new Uint8Array([1, 2]) },
      { entityId: 'changed.txt', filename: 'changed.txt', content: new Uint8Array([3]) },
      { entityId: 'added.txt', filename: 'added.txt', content: new Uint8Array([4]) },
      { entityId: 'ro-crate-metadata.json', filename: 'ro-crate-metadata.json', content: new Uint8Array([5]) },
    ] }) },
    now: () => new Date('2026-12-10T12:00:00Z'),
  })
  return { operation, requests, files }
}

describe('InvenioRDM draft update', () => {
  it('reconciles draft files, sends Invenio metadata, and records the update', async () => {
    const { operation, requests, files } = fixture()
    const result = await operation.execute({ repository, exportTarget, repositoryMetadata, crosswalkId: 'arp-invenio' })
    expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'GET /api/records/abc12', 'GET /api/records/abc12/draft',
      'GET /api/records/abc12/draft/files',
      'DELETE /api/records/abc12/draft/files/removed.txt',
      'DELETE /api/records/abc12/draft/files/changed.txt',
      'DELETE /api/records/abc12/draft/files/ro-crate-metadata.json',
      'POST /api/records/abc12/draft/files',
      'PUT /api/records/abc12/draft/files/changed.txt/content',
      'POST /api/records/abc12/draft/files/changed.txt/commit',
      'POST /api/records/abc12/draft/files',
      'PUT /api/records/abc12/draft/files/ro-crate-metadata.json/content',
      'POST /api/records/abc12/draft/files/ro-crate-metadata.json/commit',
      'POST /api/records/abc12/draft/files',
      'PUT /api/records/abc12/draft/files/added.txt/content',
      'POST /api/records/abc12/draft/files/added.txt/commit',
      'PUT /api/records/abc12/draft',
    ])
    const payload = JSON.parse(requests.at(-1).body)
    expect(payload).toEqual({
      metadata: expect.objectContaining({
        title: 'Updated data', custom_field: 'preserve',
        subjects: [{ subject: 'new keyword' }], resource_type: { id: 'dataset' },
      }),
      access: { record: 'restricted', files: 'restricted' },
      files: { enabled: true }, custom_fields: { 'example:field': 'preserve' },
    })
    expect(result).toEqual(expect.objectContaining({
      remoteId: 'abc12', addedFileCount: 1, replacedFileCount: 2,
      removedFileCount: 1, unchangedFileCount: 1,
    }))
    const log = JSON.parse(new TextDecoder().decode(files.get('workspace/.rockit/export-log.json')))
    expect(log).toHaveLength(2)
    expect(log[1]).toEqual(expect.objectContaining({
      pid: 'abc12', syncType: 'update', crosswalkFile: 'arp-invenio',
    }))
  })

  it('does not mutate published records or local export state', async () => {
    const { operation, requests, files } = fixture({ published: true })
    await expect(operation.execute({ repository, exportTarget, repositoryMetadata }))
      .rejects.toThrow(/Published InvenioRDM records/)
    expect(requests).toHaveLength(1)
    expect(files.has('workspace/.rockit/invenio-abc12-mapping.json')).toBe(false)
  })

  it('updates core RO-Crate metadata when the export has no crosswalk', async () => {
    const { operation, requests } = fixture()
    await operation.execute({ repository, exportTarget: { ...exportTarget, crosswalkFile: undefined } })
    expect(JSON.parse(requests.at(-1).body).metadata).toEqual(expect.objectContaining({
      title: 'Updated data', publication_date: '2026-12-09',
    }))
  })

  it('keeps the previous local export state when the remote update fails', async () => {
    const { operation, files } = fixture({ failOn: 'PUT /api/records/abc12/draft' })
    await expect(operation.execute({ repository, exportTarget, repositoryMetadata }))
      .rejects.toThrow(/not fully updated.*invalid metadata/)
    expect(files.has('workspace/.rockit/invenio-abc12-mapping.json')).toBe(false)
    expect(JSON.parse(new TextDecoder().decode(files.get('workspace/.rockit/export-log.json')))).toHaveLength(1)
  })
})
