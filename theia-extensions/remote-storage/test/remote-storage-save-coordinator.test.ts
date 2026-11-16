// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'
import { RemoteStorageProviderRegistry } from '../src/browser/remote-storage-provider-registry'
import { RemoteStorageSaveCoordinatorImpl } from '../src/browser/remote-storage-save-coordinator'
import { RemoteWorkspaceProviderRegistry } from '../src/browser/remote-workspace-provider-registry'
import {
  RemoteStorageProviderCapabilities,
  ROCKIT_REMOTE_STORAGE_PROVIDER_PROTOCOL_VERSION,
} from '../src/common/remote-storage-provider-protocol'
import {
  REMOTE_STORAGE_SAVE_MERGED_MARKER,
  REMOTE_STORAGE_SAVE_RELOADED_MARKER,
} from '../src/common/remote-storage-save'

const TestRemoteWorkspaceProvider = {
  id: 'test-provider',
  label: 'Test Provider',
  scheme: 'testremote',
}

const identity = {
  providerId: 'test-provider',
  accountId: 'account-1',
  rootId: '1AbC',
  fileId: 'metadata-1',
  revision: 'revision-7',
  path: '/ro-crate-metadata.json',
}

const createCoordinator = (
  registry: RemoteWorkspaceProviderRegistry,
  options: {
    providers?: RemoteStorageProviderRegistry
    prepareWrite?: jest.Mock
    commitWrite?: jest.Mock
    executeCommand?: jest.Mock
  } = {},
): RemoteStorageSaveCoordinatorImpl => {
  const coordinator = new RemoteStorageSaveCoordinatorImpl()
  Object.assign(coordinator, {
    remoteProviders: registry,
    providers: options.providers ?? new RemoteStorageProviderRegistry(),
    revisions: {
      prepareWrite: options.prepareWrite ?? jest.fn(async () => identity),
      commitWrite: options.commitWrite ?? jest.fn(async () => undefined),
    },
    commands: {
      executeCommand:
        options.executeCommand ??
        jest.fn(async () => ({ ok: true, value: { identity } })),
    },
  })
  return coordinator
}

const registerProtocolProvider = (): RemoteStorageProviderRegistry => {
  const providers = new RemoteStorageProviderRegistry()
  providers.register({
    provider: {
      id: 'test-provider',
      displayName: 'Test Provider',
      extensionId: 'rockit.test-provider',
      protocolVersion: ROCKIT_REMOTE_STORAGE_PROVIDER_PROTOCOL_VERSION,
      schemes: ['testremote'],
      capabilities: [
        RemoteStorageProviderCapabilities.FILESYSTEM_READ,
        RemoteStorageProviderCapabilities.FILESYSTEM_WRITE,
        RemoteStorageProviderCapabilities.STABLE_RESOURCE_IDENTITIES,
        RemoteStorageProviderCapabilities.RESOURCE_REVISIONS,
        RemoteStorageProviderCapabilities.EXPECTED_REVISION_WRITES,
      ],
      operations: {
        resolveResource: 'test.resolve',
        writeFile: 'test.write',
      },
    },
  })
  return providers
}

describe('RemoteStorageSaveCoordinator', () => {
  const resource = new URI('testremote://storage/1AbC/Dataset/ro-crate-metadata.json')

  test('prepares a save using the registered provider identity', async () => {
    const registry = new RemoteWorkspaceProviderRegistry()
    registry.register(TestRemoteWorkspaceProvider)
    const coordinator = createCoordinator(registry)

    expect(coordinator.handles(resource)).toBe(true)
    expect(coordinator.handles(new URI('file:///tmp/Dataset'))).toBe(false)
    expect(coordinator.target(resource)).toEqual({
      providerId: 'test-provider',
      providerLabel: 'Test Provider',
    })
    await expect(coordinator.prepareSave(resource, '{"@graph":[]}')).resolves.toEqual({
      providerId: 'test-provider',
      providerLabel: 'Test Provider',
      resource: resource.toString(),
      content: '{"@graph":[]}',
      transport: 'filesystem',
    })
  })

  test('writes through the provider using the accepted expected revision', async () => {
    const registry = new RemoteWorkspaceProviderRegistry()
    registry.register(TestRemoteWorkspaceProvider)
    const prepareWrite = jest.fn(async () => identity)
    const commitWrite = jest.fn<Promise<void>, [URI, typeof identity]>(
      async () => undefined,
    )
    const executeCommand = jest.fn(async () => ({
      ok: true,
      value: { identity: { ...identity, revision: 'revision-8' } },
    }))
    const coordinator = createCoordinator(registry, {
      providers: registerProtocolProvider(),
      prepareWrite,
      commitWrite,
      executeCommand,
    })

    const preparation = await coordinator.prepareSave(resource, '{"name":"árvíz"}')
    expect(preparation).toMatchObject({
      transport: 'provider-operation',
      identity,
      expectedRevision: 'revision-7',
    })
    await expect(coordinator.writePrepared(preparation)).resolves.toEqual({
      status: 'written',
      identity: { ...identity, revision: 'revision-8' },
    })
    expect(executeCommand).toHaveBeenCalledWith(
      'rockit.remoteStorage.executeOperation',
      expect.objectContaining({
        providerId: 'test-provider',
        operation: 'writeFile',
        input: expect.objectContaining({
          expectedRevision: 'revision-7',
          contentBase64: 'eyJuYW1lIjoiw6FydsOteiJ9',
        }),
      }),
    )
    expect(prepareWrite).toHaveBeenCalledTimes(2)
    expect(commitWrite.mock.calls[0][0].toString()).toBe(resource.toString())
    expect(commitWrite.mock.calls[0][1]).toEqual({
      ...identity,
      revision: 'revision-8',
    })
  })

  test('does not dispatch a write when the accepted revision became stale', async () => {
    const registry = new RemoteWorkspaceProviderRegistry()
    registry.register(TestRemoteWorkspaceProvider)
    const prepareWrite = jest
      .fn()
      .mockResolvedValueOnce(identity)
      .mockRejectedValueOnce(new Error('changed remotely'))
    const executeCommand = jest.fn()
    const coordinator = createCoordinator(registry, {
      providers: registerProtocolProvider(),
      prepareWrite,
      executeCommand,
    })

    const preparation = await coordinator.prepareSave(resource, '{}')
    await expect(coordinator.writePrepared(preparation)).resolves.toMatchObject({
      status: 'failed',
      error: expect.objectContaining({ message: 'changed remotely' }),
    })
    expect(executeCommand).not.toHaveBeenCalled()
  })

  test.each([
    [REMOTE_STORAGE_SAVE_MERGED_MARKER, 'merged'],
    [REMOTE_STORAGE_SAVE_RELOADED_MARKER, 'reloaded'],
  ] as const)('normalizes the %s filesystem outcome', async (marker, status) => {
    const registry = new RemoteWorkspaceProviderRegistry()
    registry.register(TestRemoteWorkspaceProvider)
    const coordinator = createCoordinator(registry)

    await expect(
      coordinator.completeSave(resource, {
        status: 'failed',
        error: new Error(`${marker}: provider detail`),
      }),
    ).resolves.toEqual({ status })
  })

  test('preserves ordinary failures and rejects an inactive provider', async () => {
    const registry = new RemoteWorkspaceProviderRegistry()
    const registration = registry.register(TestRemoteWorkspaceProvider)
    const coordinator = createCoordinator(registry)
    const failure = new Error('network unavailable')

    await expect(
      coordinator.completeSave(resource, { status: 'failed', error: failure }),
    ).resolves.toEqual({ status: 'failed', error: failure })

    registration.dispose()
    expect(coordinator.handles(resource)).toBe(true)
    await expect(coordinator.prepareSave(resource, '{}')).rejects.toThrow(
      'Test Provider remote storage provider',
    )
  })
})
