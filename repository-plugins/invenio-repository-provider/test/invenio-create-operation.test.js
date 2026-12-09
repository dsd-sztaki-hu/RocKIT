// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { InvenioClient } = require('../src/invenio-client')
const { InvenioCreateOperation } = require('../src/invenio-create-operation')
const { prepareInvenioMetadata } = require('../src/invenio-metadata')

const crate = {
  '@graph': [
    { '@id': './', '@type': 'Dataset', name: 'Sample data', datePublished: '2026-12-09', creator: { '@id': '#ada' } },
    { '@id': '#ada', '@type': 'Person', givenName: 'Ada', familyName: 'Lovelace' },
    { '@id': 'results/data.csv', '@type': 'File' },
  ],
}

describe('InvenioRDM draft export', () => {
  it('maps required RO-Crate fields and reports missing values', () => {
    expect(prepareInvenioMetadata(crate)).toEqual({
      title: 'Sample data', publication_date: '2026-12-09',
      resource_type: { id: 'dataset' },
      creators: [{ person_or_org: { type: 'personal', given_name: 'Ada', family_name: 'Lovelace' } }],
    })
    expect(() => prepareInvenioMetadata({ '@graph': [{ '@id': './', '@type': 'Dataset' }] }))
      .toThrow(/title or name.*publication_date or datePublished.*creator/)
  })

  it('creates a draft, uploads each file through initialize/content/commit, and records the export', async () => {
    const calls = []
    const fetchImpl = jest.fn(async (url, init) => {
      calls.push({ url, init })
      const payload = url.endsWith('/api/records')
        ? { id: 'abc12-def34', links: { self_html: 'https://repo.example.org/uploads/abc12-def34' } }
        : {}
      return { ok: true, text: async () => JSON.stringify(payload) }
    })
    const files = new Map([['workspace/ro-crate-metadata.json', new TextEncoder().encode(JSON.stringify(crate))]])
    const written = new Map()
    const vscode = {
      workspace: {
        workspaceFolders: [{ uri: 'workspace' }],
        fs: {
          readFile: async uri => {
            if (!files.has(uri)) throw new Error('File not found')
            return files.get(uri)
          },
          createDirectory: async () => {},
          writeFile: async (uri, content) => written.set(uri, content),
        },
      },
      Uri: { joinPath: (base, ...parts) => [base, ...parts].join('/') },
    }
    const operation = new InvenioCreateOperation({
      vscode,
      clientFactory: repository => new InvenioClient({
        baseUrl: repository.baseUrl, token: repository.apiKey, fetchImpl,
      }),
      uploadPackage: { prepare: async () => ({ files: [
        { entityId: 'results/data.csv', filename: 'results__data.csv', content: new Uint8Array([1, 2]) },
        { entityId: 'ro-crate-metadata.json', filename: 'ro-crate-metadata.json', content: new Uint8Array([3]) },
      ] }) },
      now: () => new Date('2026-12-09T12:00:00Z'),
    })
    const repository = { id: 'repo-1', baseUrl: 'https://repo.example.org', apiKey: 'secret' }
    const result = await operation.execute({ repository })

    expect(calls.map(call => `${call.init.method} ${new URL(call.url).pathname}`)).toEqual([
      'POST /api/records',
      'POST /api/records/abc12-def34/draft/files',
      'PUT /api/records/abc12-def34/draft/files/results__data.csv/content',
      'POST /api/records/abc12-def34/draft/files/results__data.csv/commit',
      'POST /api/records/abc12-def34/draft/files',
      'PUT /api/records/abc12-def34/draft/files/ro-crate-metadata.json/content',
      'POST /api/records/abc12-def34/draft/files/ro-crate-metadata.json/commit',
    ])
    expect(JSON.parse(calls[0].init.body)).toEqual({
      metadata: prepareInvenioMetadata(crate), files: { enabled: true },
    })
    expect(calls[2].init.body).toEqual(new Uint8Array([1, 2]))
    expect(result).toEqual({
      providerId: 'invenio', remoteId: 'abc12-def34', state: 'draft',
      landingPage: 'https://repo.example.org/uploads/abc12-def34',
      mappingFile: 'invenio-abc12-def34-mapping.json', uploadedFileCount: 2,
    })
    const decode = uri => JSON.parse(new TextDecoder().decode(written.get(uri)))
    expect(decode('workspace/.rockit/invenio-abc12-def34-mapping.json')).toEqual({
      'results/data.csv': 'results__data.csv',
      'ro-crate-metadata.json': 'ro-crate-metadata.json',
    })
    expect(decode('workspace/.rockit/export-log.json')[0]).toEqual(expect.objectContaining({
      pid: 'abc12-def34', repositoryId: 'repo-1', syncType: 'create', remoteState: 'draft',
    }))
  })
})
