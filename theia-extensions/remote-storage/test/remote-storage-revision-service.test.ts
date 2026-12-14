/** @jest-environment jsdom */

// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'
import { RemoteStorageProviderRegistry } from '../src/browser/remote-storage-provider-registry'
import { RemoteStorageRevisionService } from '../src/browser/remote-storage-revision-service'
import {
  RemoteStorageProviderCapabilities,
  ROCKIT_REMOTE_STORAGE_PROVIDER_PROTOCOL_VERSION,
} from '../src/common/remote-storage-provider-protocol'

const resource = new URI('test-storage://drive/root-1/Research/ro-crate-metadata.json')
const identity = {
  providerId: 'test-storage',
  accountId: 'account-1',
  rootId: 'root-1',
  fileId: 'metadata-1',
  revision: 'revision-1',
  path: '/ro-crate-metadata.json',
}

function createFixture(resolvedIdentities = [identity]) {
  const providers = new RemoteStorageProviderRegistry()
  providers.register({
    provider: {
      id: 'test-storage',
      displayName: 'Test Storage',
      extensionId: 'rockit.test-storage-provider',
      protocolVersion: ROCKIT_REMOTE_STORAGE_PROVIDER_PROTOCOL_VERSION,
      schemes: ['test-storage'],
      capabilities: [
        RemoteStorageProviderCapabilities.FILESYSTEM_READ,
        RemoteStorageProviderCapabilities.STABLE_RESOURCE_IDENTITIES,
        RemoteStorageProviderCapabilities.RESOURCE_REVISIONS,
      ],
      operations: { resolveResource: 'test.resolve' },
    },
  })
  const stored = new Map<string, unknown>()
  const setData = jest.fn(async (key: string, value: unknown) => {
    stored.set(key, value)
  })
  const executeCommand = jest.fn(async () => {
    const next = resolvedIdentities.shift() ?? identity
    return {
      ok: true,
      value: { identity: next, kind: 'file', name: 'ro-crate-metadata.json' },
    }
  })
  const service = new RemoteStorageRevisionService()
  Object.assign(service, {
    providers,
    commands: { executeCommand },
    storage: {
      getData: jest.fn(async (key: string) => stored.get(key)),
      setData,
    },
    workspaceService: { workspace: undefined },
  })
  return { executeCommand, service, setData, stored }
}

describe('RemoteStorageRevisionService', () => {
  test('persists the revision loaded for a remote metadata resource', async () => {
    const fixture = createFixture()

    await expect(fixture.service.observeLoaded(resource)).resolves.toEqual(identity)
    await expect(fixture.service.acceptedIdentity(resource)).resolves.toEqual(identity)
    expect(fixture.executeCommand).toHaveBeenCalledWith(
      'rockit.remoteStorage.executeOperation',
      {
        providerId: 'test-storage',
        operation: 'resolveResource',
        input: { uri: resource.toString() },
      },
    )
    expect(fixture.setData).toHaveBeenCalledTimes(1)
  })

  test('allows Save only while the current revision matches the loaded one', async () => {
    const fixture = createFixture([
      identity,
      identity,
      { ...identity, revision: 'revision-2' },
    ])

    await fixture.service.observeLoaded(resource)
    await expect(fixture.service.prepareWrite(resource)).resolves.toEqual(identity)
    await expect(fixture.service.prepareWrite(resource)).rejects.toThrow(
      'changed remotely',
    )
  })

  test('blocks Save when no loaded or reviewed revision is available', async () => {
    const fixture = createFixture([identity])

    await expect(fixture.service.prepareWrite(resource)).rejects.toThrow(
      'no loaded revision',
    )
  })

  test('accepts only the exact revision shown in merge review', async () => {
    const reviewed = { ...identity, revision: 'revision-2' }
    const fixture = createFixture([reviewed, reviewed])

    await expect(fixture.service.acceptReviewed(resource, 'revision-1')).rejects.toThrow(
      'changed remotely',
    )
    await expect(fixture.service.acceptReviewed(resource, 'revision-2')).resolves.toEqual(
      reviewed,
    )
    await expect(fixture.service.acceptedIdentity(resource)).resolves.toEqual(reviewed)
  })

  test('advances and persists the accepted revision after a successful write', async () => {
    const written = { ...identity, revision: 'revision-2' }
    const fixture = createFixture([identity])

    await fixture.service.observeLoaded(resource)
    await fixture.service.commitWrite(resource, written)

    await expect(fixture.service.acceptedIdentity(resource)).resolves.toEqual(written)
    expect(fixture.setData).toHaveBeenCalledTimes(2)
  })

  test('accepts a newer revision after its metadata was proven equivalent', async () => {
    const equivalent = { ...identity, revision: 'revision-2' }
    const fixture = createFixture([identity, equivalent])

    await fixture.service.observeLoaded(resource)
    await expect(
      fixture.service.acceptEquivalent(resource, 'revision-2'),
    ).resolves.toEqual(equivalent)

    await expect(fixture.service.acceptedIdentity(resource)).resolves.toEqual(equivalent)
    expect(fixture.setData).toHaveBeenCalledTimes(2)
  })
})
