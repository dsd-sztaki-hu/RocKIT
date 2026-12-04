// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const assert = require('node:assert/strict')

const { RohubLinkOperation } = require('../src/rohub-link-operation')

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const IDENTIFIER = 'b83a814a-27e6-499c-a6b2-61a0a921e53b'

function testEnvironment() {
  const sharedFileId = `https://w3id.org/ro-id/${IDENTIFIER}/resources/shared`
  const localCrate = {
    '@context': 'https://w3id.org/ro/crate/1.1/context',
    '@graph': [
      {
        '@id': './',
        '@type': 'Dataset',
        name: './',
        title: 'Local dataset',
      },
      { '@id': sharedFileId, '@type': 'File', name: 'Already linked' },
      { '@id': 'data/result.csv', '@type': 'File', name: 'Result table' },
      { '@id': 'data/ambiguous.csv', '@type': 'File', name: 'Repeated name' },
    ],
  }
  const remoteCrate = {
    '@context': 'https://w3id.org/ro/crate/1.1/context',
    '@graph': [
      { '@id': './', '@type': 'Dataset', name: 'Remote dataset' },
      { '@id': sharedFileId, '@type': 'File', name: 'Already linked' },
      { '@id': 'https://w3id.org/ro-id/example/resources/result', '@type': 'File', name: 'Result table' },
      { '@id': 'https://w3id.org/ro-id/example/resources/repeated-1', '@type': 'File', name: 'Repeated name' },
      { '@id': 'https://w3id.org/ro-id/example/resources/repeated-2', '@type': 'File', name: 'Repeated name' },
    ],
  }
  const files = new Map([
    ['workspace/ro-crate-metadata.json', encoder.encode(JSON.stringify(localCrate))],
  ])
  const written = new Map()
  const vscode = {
    workspace: {
      workspaceFolders: [{ uri: 'workspace' }],
      fs: {
        async readFile(uri) {
          if (written.has(uri)) return written.get(uri)
          if (files.has(uri)) return files.get(uri)
          throw new Error('File not found')
        },
        async writeFile(uri, content) {
          written.set(uri, content)
        },
        async createDirectory() {},
        async stat(uri) {
          if (files.has(uri) || written.has(uri)) return { type: 1 }
          throw new Error('File not found')
        },
      },
    },
    Uri: {
      joinPath(base, ...parts) {
        return [base, ...parts].join('/')
      },
    },
  }
  const authentication = { accessToken: jest.fn().mockResolvedValue('access-token') }
  const client = {
    getResearchObject: jest.fn().mockResolvedValue({
      identifier: IDENTIFIER,
      title: 'Remote dataset',
      shared_link: `https://w3id.org/ro-id/${IDENTIFIER}`,
      status: 'LIVE',
    }),
    downloadCrateMetadata: jest.fn().mockResolvedValue(remoteCrate),
  }
  const operation = new RohubLinkOperation({
    vscode,
    authentication,
    clientFactory: () => client,
    now: () => new Date('2026-11-04T09:00:00.000Z'),
    randomId: () => 'rohub-mapping',
  })
  const input = {
    repository: {
      id: 'rohub-1',
      baseUrl: 'https://api.rohub.org/api/',
      providerId: 'rohub',
    },
    datasetUrl: `https://www.rohub.org/${IDENTIFIER}?activetab=overview`,
  }
  return { operation, input, authentication, client, written, sharedFileId }
}

describe('ROHub link operation', () => {
  it('previews local and remote titles without downloading or writing link state', async () => {
    const env = testEnvironment()

    await expect(env.operation.execute({ ...env.input, mode: 'preview' })).resolves.toEqual({
      providerId: 'rohub',
      remoteId: IDENTIFIER,
      localDatasetTitle: 'Local dataset',
      remoteDatasetTitle: 'Remote dataset',
      titleMismatch: true,
    })
    expect(env.authentication.accessToken).toHaveBeenCalledWith({
      ...env.input,
      mode: 'preview',
    })
    expect(env.client.getResearchObject).toHaveBeenCalledWith(IDENTIFIER, 'access-token')
    expect(env.client.downloadCrateMetadata).not.toHaveBeenCalled()
    expect(env.written.size).toBe(0)
  })

  it('maps exact and uniquely named files while leaving ambiguous matches unmapped', async () => {
    const env = testEnvironment()

    const result = await env.operation.execute({ ...env.input, mode: 'link' })

    expect(env.client.downloadCrateMetadata)
      .toHaveBeenCalledWith(IDENTIFIER, 'access-token')
    const mapping = JSON.parse(decoder.decode(
      env.written.get('workspace/.rockit/rohub-mapping.json'),
    ))
    assert.deepEqual(mapping, {
      [env.sharedFileId]: env.sharedFileId,
      'data/ambiguous.csv': '',
      'data/result.csv': 'https://w3id.org/ro-id/example/resources/result',
    })
    const log = JSON.parse(decoder.decode(
      env.written.get('workspace/.rockit/export-log.json'),
    ))
    expect(log[0]).toEqual(expect.objectContaining({
      pid: IDENTIFIER,
      target: `https://w3id.org/ro-id/${IDENTIFIER}`,
      repository: 'https://api.rohub.org',
      mappingFile: 'rohub-mapping.json',
      syncType: 'update',
      remoteState: 'live',
    }))
    expect(result).toEqual(expect.objectContaining({
      remoteId: IDENTIFIER,
      mappedEntityCount: 2,
      unmappedEntityIds: ['data/ambiguous.csv'],
    }))

    await expect(env.operation.listTargets({ repository: env.input.repository }))
      .resolves.toEqual([
        expect.objectContaining({
          pid: IDENTIFIER,
          target: `https://w3id.org/ro-id/${IDENTIFIER}`,
          repository: 'https://api.rohub.org',
          mappingFile: 'rohub-mapping.json',
          datasetName: 'Local dataset',
          status: 'success',
        }),
      ])
  })

  it.each([
    IDENTIFIER,
    `rohub:${IDENTIFIER}`,
    `https://w3id.org/ro-id/${IDENTIFIER}`,
    `https://api.rohub.org/api/ros/${IDENTIFIER}/`,
    `https://www.rohub.org/roedit?ro=${IDENTIFIER}`,
  ])('accepts ROHub identifier form %s', (value) => {
    const env = testEnvironment()
    expect(env.operation.extractIdentifier(value)).toBe(IDENTIFIER)
  })

  it('rejects values without a Research Object UUID before calling ROHub', async () => {
    const env = testEnvironment()

    await expect(env.operation.execute({
      ...env.input,
      datasetUrl: 'https://www.rohub.org/not-an-id',
      mode: 'preview',
    })).rejects.toThrow('Could not extract an ROHub Research Object UUID')
    expect(env.client.getResearchObject).not.toHaveBeenCalled()
  })
})
