// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { createHash } = require('node:crypto')
const { InvenioClient } = require('../src/invenio-client')
const { InvenioImportOperation } = require('../src/invenio-import-operation')
const { InvenioLinkOperation } = require('../src/invenio-link-operation')
const { invenioRecordId } = require('../src/invenio-record-url')

const encode = value => new TextEncoder().encode(value)
const decode = value => new TextDecoder().decode(value)
const checksum = value => `md5:${createHash('md5').update(value).digest('hex')}`
const repository = { id: 'repo-1', baseUrl: 'https://repo.example.org', apiKey: 'secret' }
const crate = { '@graph': [
  { '@id': './', '@type': 'Dataset', name: 'Local data', hasPart: { '@id': 'data/file.txt' } },
  { '@id': 'data/file.txt', '@type': 'File', name: 'file.txt' },
] }

function fixture({ published = true, withCrate = true, uploadedCrate = crate,
  fileNames = ['data__file.txt'] } = {}) {
  const fileContent = encode('remote file')
  const remoteCrate = encode(JSON.stringify(uploadedCrate))
  const files = new Map([['workspace/ro-crate-metadata.json', encode(JSON.stringify(crate))]])
  const directories = new Set(['parent', 'workspace'])
  const requests = []
  const fetchImpl = jest.fn(async (url, init) => {
    const path = new URL(url).pathname
    requests.push(`${init.method} ${path}`)
    if (path === '/api/records/abc12' && !published) {
      return { ok: false, status: 404, text: async () => '' }
    }
    if (path.endsWith('/content')) {
      const bytes = path.endsWith('/ro-crate-metadata.json/content') ? remoteCrate : fileContent
      return { ok: true, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }
    }
    const payload = path.endsWith('/files') ? { entries: [
      ...(withCrate ? [{ key: 'ro-crate-metadata.json', checksum: checksum(remoteCrate) }] : []),
      ...fileNames.map(key => ({ key, checksum: checksum(fileContent), size: fileContent.length })),
    ] } : {
      id: 'abc12', is_published: published,
      metadata: { title: 'Remote data', publication_date: '2026-12-10',
        resource_type: { id: 'dataset' }, creators: [], subjects: [{ subject: 'research' }] },
      links: { self_html: `https://repo.example.org/${published ? 'records' : 'uploads'}/abc12` },
      access: { record: 'public', files: 'public' },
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
      createDirectory: async uri => directories.add(uri),
      stat: async uri => {
        if (!files.has(uri) && !directories.has(uri)) throw new Error('File not found')
        return { type: directories.has(uri) ? 2 : 1 }
      },
    } },
    Uri: { joinPath: (base, ...parts) => [base, ...parts].join('/'), parse: value => value },
  }
  const clientFactory = config => new InvenioClient({
    baseUrl: config.baseUrl, token: config.apiKey, fetchImpl,
  })
  return { vscode, clientFactory, files, requests, fileContent }
}

describe('InvenioRDM import and link', () => {
  it('accepts record and upload URLs only from the configured repository', () => {
    expect(invenioRecordId('https://repo.example.org/records/abc12', repository.baseUrl)).toBe('abc12')
    expect(invenioRecordId('https://repo.example.org/uploads/abc12-def34', repository.baseUrl)).toBe('abc12-def34')
    expect(invenioRecordId('https://other.example.org/records/abc12', repository.baseUrl)).toBeUndefined()
    expect(invenioRecordId('https://repo.example.org/records/../admin', repository.baseUrl)).toBeUndefined()
  })

  it('imports a published record, its uploaded RO-Crate, and its files', async () => {
    const env = fixture()
    const operation = new InvenioImportOperation({
      vscode: env.vscode, clientFactory: env.clientFactory, randomId: () => 'fixed',
      now: () => new Date('2026-12-10T12:00:00Z'),
    })
    const result = await operation.execute({
      repository, recordUrl: 'https://repo.example.org/records/abc12',
      targetParentUri: 'parent', crosswalkId: 'schema-org-invenio',
    })
    expect(result).toEqual(expect.objectContaining({
      state: 'published', remoteId: 'abc12', downloadedFileCount: 1,
      hasUploadedRoCrateMetadata: true, importedWorkspaceUri: 'parent/invenio-abc12',
      repositoryMetadata: expect.objectContaining({ title: 'Remote data', keywords: ['research'] }),
    }))
    expect(env.files.get('parent/invenio-abc12/data/file.txt')).toEqual(env.fileContent)
    expect(result.crate['@graph'][0].name).toBe('Local data')
    expect(JSON.parse(decode(env.files.get('parent/invenio-abc12/.rockit/invenio-abc12-fixed-mapping.json'))))
      .toEqual({ 'ro-crate-metadata.json': 'ro-crate-metadata.json', 'data/file.txt': 'data__file.txt' })
    const log = JSON.parse(decode(env.files.get('parent/invenio-abc12/.rockit/export-log.json')))
    expect(log[0]).toEqual(expect.objectContaining({
      pid: 'abc12', crosswalkFile: 'schema-org-invenio', status: 'cancelled',
    }))
    expect(env.requests).toContain('GET /api/records/abc12/files/data__file.txt/content')
  })

  it('generates a valid RO-Crate when the remote record has no uploaded crate', async () => {
    const env = fixture({ published: false, withCrate: false })
    const operation = new InvenioImportOperation({
      vscode: env.vscode, clientFactory: env.clientFactory, randomId: () => 'fixed',
    })
    const result = await operation.execute({
      repository, recordUrl: 'https://repo.example.org/uploads/abc12', targetParentUri: 'parent',
    })
    expect(result).toEqual(expect.objectContaining({ state: 'draft', hasUploadedRoCrateMetadata: false }))
    expect(result.crate['@graph']).toEqual(expect.arrayContaining([
      expect.objectContaining({ '@id': './', hasPart: [{ '@id': 'data/file.txt' }] }),
      expect.objectContaining({ '@id': 'data/file.txt', '@type': 'File' }),
    ]))
  })

  it('preserves nested Dataset relationships when importing files with repeated names', async () => {
    const nestedCrate = { '@graph': [
      { '@id': './', '@type': 'Dataset', name: 'Root',
        hasPart: [{ '@id': 'd_5_0/' }, { '@id': 'd_5_1/' }] },
      { '@id': 'd_5_0/', '@type': 'Dataset', hasPart: { '@id': 'd_5_0/0.txt' } },
      { '@id': 'd_5_1/', '@type': 'Dataset' },
      { '@id': 'd_5_0/0.txt', '@type': 'File', name: '0.txt' },
      { '@id': 'd_5_1/0.txt', '@type': 'File', name: '0.txt',
        '@reverse': { hasPart: { '@id': 'd_5_1/' } } },
    ] }
    const env = fixture({ uploadedCrate: nestedCrate,
      fileNames: ['d_5_0__0.txt', 'd_5_1__0.txt', 'd_5_0__extra.txt'] })
    const operation = new InvenioImportOperation({
      vscode: env.vscode, clientFactory: env.clientFactory, randomId: () => 'fixed',
    })
    const result = await operation.execute({
      repository, recordUrl: 'https://repo.example.org/records/abc12', targetParentUri: 'parent',
    })
    const graph = result.crate['@graph']
    expect(graph.find(entity => entity['@id'] === './').hasPart)
      .toEqual([{ '@id': 'd_5_0/' }, { '@id': 'd_5_1/' }])
    expect(graph.find(entity => entity['@id'] === 'd_5_0/').hasPart)
      .toEqual([{ '@id': 'd_5_0/0.txt' }, { '@id': 'd_5_0/extra.txt' }])
    expect(graph.find(entity => entity['@id'] === 'd_5_1/').hasPart).toBeUndefined()
    expect(graph.find(entity => entity['@id'] === 'd_5_1/0.txt')['@reverse'])
      .toEqual({ hasPart: { '@id': 'd_5_1/' } })
    expect(env.files.get('parent/invenio-abc12/d_5_0/0.txt')).toEqual(env.fileContent)
    expect(env.files.get('parent/invenio-abc12/d_5_1/0.txt')).toEqual(env.fileContent)
    expect(env.files.get('parent/invenio-abc12/d_5_0/extra.txt')).toEqual(env.fileContent)
  })

  it('previews a title mismatch and links the current workspace without remote writes', async () => {
    const env = fixture({ published: false })
    const operation = new InvenioLinkOperation({
      vscode: env.vscode, clientFactory: env.clientFactory, randomId: () => 'fixed',
      now: () => new Date('2026-12-10T12:00:00Z'),
    })
    const input = { repository, datasetUrl: 'https://repo.example.org/uploads/abc12' }
    const preview = await operation.execute({ ...input, mode: 'preview' })
    expect(preview).toEqual(expect.objectContaining({
      localDatasetTitle: 'Local data', remoteDatasetTitle: 'Remote data', titleMismatch: true,
    }))
    expect(env.files.has('workspace/.rockit/export-log.json')).toBe(false)
    const result = await operation.execute({ ...input, mode: 'link', crosswalkId: 'arp-invenio' })
    expect(result).toEqual(expect.objectContaining({
      mappedEntityCount: 2, unmappedEntityIds: [],
      mappingFileName: 'invenio-abc12-fixed-mapping.json',
    }))
    expect(JSON.parse(decode(env.files.get('workspace/.rockit/invenio-abc12-fixed-mapping.json'))))
      .toEqual({ 'ro-crate-metadata.json': 'ro-crate-metadata.json', 'data/file.txt': 'data__file.txt' })
    expect(JSON.parse(decode(env.files.get('workspace/.rockit/export-log.json')))[0])
      .toEqual(expect.objectContaining({ crosswalkFile: 'arp-invenio', status: 'success' }))
    expect(env.requests.every(request => request.startsWith('GET '))).toBe(true)
  })
})
