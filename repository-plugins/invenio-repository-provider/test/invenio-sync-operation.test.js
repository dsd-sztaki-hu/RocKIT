// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { createHash } = require('node:crypto')
const { InvenioClient } = require('../src/invenio-client')
const { InvenioSyncOperation } = require('../src/invenio-sync-operation')

const encode = value => new TextEncoder().encode(value)
const decode = value => new TextDecoder().decode(value)
const checksum = value => `md5:${createHash('md5').update(value).digest('hex')}`

function fixture(mode = 'complete', published = false) {
  const localCrate = { '@graph': [
    { '@id': './', '@type': 'Dataset', name: 'Local title' },
    { '@id': 'data/existing.txt', '@type': 'File' },
  ] }
  const remoteCrate = { '@graph': [
    { '@id': './', '@type': 'Dataset', name: 'Uploaded title' },
    { '@id': 'data/existing.txt', '@type': 'File' },
    { '@id': 'data/new.txt', '@type': 'File' },
  ] }
  const remoteExisting = encode('remote version')
  const remoteNew = encode('new remote file')
  const files = new Map([
    ['workspace/ro-crate-metadata.json', encode(JSON.stringify(localCrate))],
    ['workspace/data/existing.txt', encode('local version')],
    ['workspace/.rockit/invenio-abc12-mapping.json', encode(JSON.stringify({
      'data/existing.txt': 'data__existing.txt', 'ro-crate-metadata.json': 'ro-crate-metadata.json',
    }))],
  ])
  const requests = []
  const fetchImpl = jest.fn(async (url, init) => {
    const path = new URL(url).pathname
    requests.push(`${init.method} ${path}`)
    if (path === '/api/records/abc12' && !published) {
      return { ok: false, status: 404, text: async () => '' }
    }
    if (path.endsWith('/content')) {
      const content = path.endsWith('/ro-crate-metadata.json/content') ? encode(JSON.stringify(remoteCrate))
        : path.endsWith('/data__existing.txt/content') ? remoteExisting : remoteNew
      return { ok: true, arrayBuffer: async () => content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength) }
    }
    const payload = path.endsWith('/files') ? { entries: [
      { key: 'ro-crate-metadata.json', checksum: checksum(encode(JSON.stringify(remoteCrate))) },
      { key: 'data__existing.txt', checksum: checksum(remoteExisting), size: remoteExisting.length },
      { key: 'data__new.txt', checksum: checksum(remoteNew), size: remoteNew.length },
    ] } : {
      id: 'abc12', is_published: published,
      metadata: {
        title: 'Repository title', publication_date: '2026-12-10',
        resource_type: { id: 'dataset' },
        creators: [{ person_or_org: { type: 'personal', family_name: 'Lovelace', given_name: 'Ada' } }],
        subjects: [{ subject: 'research' }],
        contributors: [{ person_or_org: { type: 'organizational', name: 'CERN' }, role: { id: 'hostinginstitution' } }],
        dates: [{ date: '2026-01-01', type: { id: 'collected' } }],
        references: [{ reference: 'A reference' }],
        related_identifiers: [{ identifier: '10.1234/related', scheme: 'doi', relation_type: { id: 'cites' } }],
        additional_descriptions: [{ description: 'Sampling method', type: { id: 'methods' } }],
      },
      access: { record: 'public', files: 'public' },
      links: { self_html: 'https://repo.example.org/uploads/abc12' },
    }
    return { ok: true, text: async () => JSON.stringify(payload) }
  })
  const vscode = {
    workspace: { workspaceFolders: [{ uri: 'workspace' }], fs: {
      readFile: async uri => {
        if (!files.has(uri)) throw new Error('File not found')
        return files.get(uri)
      },
      writeFile: async (uri, content) => files.set(uri, content),
      createDirectory: async () => {},
    } },
    Uri: { joinPath: (base, ...parts) => [base, ...parts].join('/') },
  }
  const operation = new InvenioSyncOperation({
    vscode,
    clientFactory: repository => new InvenioClient({
      baseUrl: repository.baseUrl, token: repository.apiKey, fetchImpl,
    }),
  })
  const input = {
    repository: { id: 'repo-1', baseUrl: 'https://repo.example.org', apiKey: 'secret' },
    exportTarget: { pid: 'abc12', mappingFile: 'invenio-abc12-mapping.json',
      target: 'https://repo.example.org/uploads/abc12', repositoryId: 'repo-1' },
    syncMode: mode, crosswalkId: 'arp-invenio',
  }
  return { operation, input, files, requests, remoteExisting, remoteNew }
}

describe('InvenioRDM sync', () => {
  it('downloads changed and new draft files and returns metadata for the app merge', async () => {
    const { operation, input, files, requests, remoteExisting, remoteNew } = fixture()
    const result = await operation.execute(input)
    expect(files.get('workspace/data/existing.txt')).toEqual(remoteExisting)
    expect(files.get('workspace/data/new.txt')).toEqual(remoteNew)
    expect(decode(files.get('workspace/ro-crate-metadata.json'))).toContain('Local title')
    expect(result).toEqual(expect.objectContaining({
      state: 'draft', downloadedFileCount: 1, replacedFileCount: 1,
      metadataSource: 'complete',
      repositoryMetadata: expect.objectContaining({
        title: 'Repository title', creators: [{ name: 'Lovelace, Ada' }], keywords: ['research'],
        contributors: [{ name: 'CERN', type: 'hostinginstitution' }],
        dates: [{ date: '2026-01-01', type: 'collected' }],
        references: ['A reference'],
        related_identifiers: [{ identifier: '10.1234/related', scheme: 'doi', relation: 'cites' }],
        method: 'Sampling method',
      }),
    }))
    expect(result.localCrate['@graph'][0].name).toBe('Local title')
    expect(result.remoteCrate['@graph'][0].name).toBe('Uploaded title')
    expect(requests).toContain('GET /api/records/abc12/draft/files/data__new.txt/content')
    expect(JSON.parse(decode(files.get('workspace/.rockit/invenio-abc12-mapping.json'))))
      .toEqual(expect.objectContaining({ 'data/new.txt': 'data__new.txt' }))
  })

  it('keeps existing local files in remote-additions mode', async () => {
    const { operation, input, files, remoteNew } = fixture('remote-additions')
    const result = await operation.execute(input)
    expect(decode(files.get('workspace/data/existing.txt'))).toBe('local version')
    expect(files.get('workspace/data/new.txt')).toEqual(remoteNew)
    expect(result).toEqual(expect.objectContaining({ keptLocalFileCount: 1, replacedFileCount: 0 }))
  })

  it('uses the published record and file endpoints when the record is published', async () => {
    const { operation, input, requests } = fixture('complete', true)
    const result = await operation.execute(input)
    expect(result.state).toBe('published')
    expect(requests).toContain('GET /api/records/abc12/files')
    expect(requests).toContain('GET /api/records/abc12/files/data__new.txt/content')
  })

  it('synthesizes remote crate metadata when a linked record has no uploaded RO-Crate', async () => {
    const { operation, input, files } = fixture()
    const normalize = operation.normalizeRemoteFiles.bind(operation)
    operation.normalizeRemoteFiles = payload => normalize(payload)
      .filter(file => file.key !== 'ro-crate-metadata.json')
    const result = await operation.execute(input)
    expect(result.remoteCrate['@graph']).toEqual(expect.arrayContaining([
      expect.objectContaining({ '@id': './', name: 'Repository title' }),
      expect.objectContaining({ '@id': 'data/new.txt', '@type': 'File' }),
    ]))
    expect(files.get('workspace/data/new.txt')).toBeDefined()
  })

  it('rejects unsafe remote filenames before writing outside the workspace', async () => {
    const { operation, input, files } = fixture()
    operation.normalizeRemoteFiles = () => [
      { key: 'ro-crate-metadata.json' }, { key: '../unsafe.txt' },
    ]
    await expect(operation.execute(input)).rejects.toThrow(/no safe workspace path/)
    expect(files.has('unsafe.txt')).toBe(false)
  })
})
