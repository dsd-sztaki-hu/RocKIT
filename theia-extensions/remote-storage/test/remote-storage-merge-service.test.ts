/** @jest-environment jsdom */

// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'
import { webcrypto } from 'crypto'
import { RemoteStorageMergeServiceImpl } from '../src/browser/remote-storage-merge-service-impl'

const uri = new URI('remote://storage/root/Dataset/ro-crate-metadata.json')
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
const crate = (name: string, description: string) => ({
  '@graph': [{ '@id': './', name, description }],
})

function createService(remote: unknown, revisions = ['r2', 'r2']) {
  const service = new RemoteStorageMergeServiceImpl() as any
  service.fileService = {
    readFile: jest.fn(async () => ({
      value: { toString: () => JSON.stringify(remote) },
    })),
  }
  service.revisions = {
    currentIdentity: jest.fn(async () => ({
      providerId: 'test-provider',
      rootId: 'root',
      fileId: 'metadata',
      revision: revisions.shift(),
      path: '/ro-crate-metadata.json',
    })),
  }
  return service
}

describe('RemoteStorageMergeService', () => {
  test('merges a mounted file using its content revision', async () => {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto })
    const service = createService(crate('Original', 'Drive'))
    const preview = await service.preview(
      new URI('file:///Drive/Dataset/ro-crate-metadata.json'),
      encode(crate('Local', 'Original')),
      encode(crate('Original', 'Original')),
    )
    expect(preview).toMatchObject({ status: 'merged' })
    expect(preview.revision).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(JSON.parse(preview.metadataJson)['@graph'][0]).toMatchObject({
      name: 'Local', description: 'Drive',
    })
    expect(service.revisions.currentIdentity).not.toHaveBeenCalled()
  })

  test('merges the current provider bytes without accepting its revision', async () => {
    const service = createService(crate('Original', 'Remote'))
    const preview = await service.preview(
      uri,
      encode(crate('Local', 'Original')),
      encode(crate('Original', 'Original')),
    )

    expect(preview).toMatchObject({
      status: 'merged',
      revision: 'r2',
      localChangeCount: 1,
      remoteChangeCount: 1,
    })
    expect(JSON.parse(preview.metadataJson)['@graph'][0]).toMatchObject({
      name: 'Local',
      description: 'Remote',
    })
  })

  test('returns field conflicts for interactive resolution', async () => {
    const service = createService(crate('Remote', 'Original'))
    const preview = await service.preview(
      uri,
      encode(crate('Local', 'Original')),
      encode(crate('Original', 'Original')),
    )

    expect(preview.status).toBe('conflict')
    if (preview.status === 'conflict') {
      expect(preview.conflict.conflictingPaths).toEqual(['/@graph[@id="./"]/name'])
    }
  })

  test('rejects a preview if the provider revision changes during its read', async () => {
    const service = createService(crate('Remote', 'Original'), ['r2', 'r3'])
    await expect(
      service.preview(
        uri,
        encode(crate('Local', 'Original')),
        encode(crate('Original', 'Original')),
      ),
    ).rejects.toThrow('changed while the preview was being built')
  })
})
