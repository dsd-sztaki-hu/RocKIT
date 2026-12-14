/** @jest-environment jsdom */

// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { CommandService } from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { DataSourceService } from 'data-sources/lib/browser'
import { RemoteStorageProviderCommandBridge } from '../src/browser/remote-storage-provider-command-bridge'
import { RemoteStorageProviderRegistry } from '../src/browser/remote-storage-provider-registry'
import { isSameRemoteResource } from '../src/common/remote-resource-identity'
import { mergeRemoteRoCrate } from '../src/common/remote-ro-crate-merge'
import {
  RemoteStorageChangePage,
  RemoteStorageOperationInput,
  RemoteStorageOperationInvocation,
  RemoteStorageOperationResponse,
  RemoteStorageProviderErrorCodes,
  RemoteStorageProviderOperation,
  RemoteStorageProviderOperations,
  RemoteStorageRootReference,
} from '../src/common/remote-storage-provider-protocol'
import {
  IN_MEMORY_EXTENSION_ID,
  IN_MEMORY_PROVIDER_ID,
  InMemoryRemoteStorageProvider,
} from './support/in-memory-remote-storage-provider'

const baseCrate = {
  '@context': 'https://w3id.org/ro/crate/1.1/context',
  '@graph': [
    {
      '@id': './',
      '@type': 'Dataset',
      name: 'Original dataset',
      description: 'Original description',
    },
  ],
}

interface TestableDataSourceService {
  storageService: {
    getData: jest.Mock
    setData: jest.Mock
  }
  init(): void
}

const createDataSources = (): DataSourceService => {
  const service = new DataSourceService()
  const testable = service as unknown as TestableDataSourceService
  testable.storageService = {
    getData: jest.fn(async () => []),
    setData: jest.fn(async () => undefined),
  }
  testable.init()
  return service
}

const createHarness = () => {
  const provider = new InMemoryRemoteStorageProvider(JSON.stringify(baseCrate))
  const registry = new RemoteStorageProviderRegistry()
  registry.register({ provider: provider.registration })
  const commandService = {
    executeCommand: jest.fn((commandId: string, input: unknown) =>
      provider.executeCommand(commandId, input),
    ),
  } as unknown as CommandService
  const bridge = new RemoteStorageProviderCommandBridge(registry, commandService)
  const execute = <TOperation extends RemoteStorageProviderOperation>(
    operation: TOperation,
    input: RemoteStorageOperationInput<TOperation>,
  ): Promise<RemoteStorageOperationResponse<TOperation>> =>
    bridge.execute({
      providerId: IN_MEMORY_PROVIDER_ID,
      operation,
      input,
    } as RemoteStorageOperationInvocation) as Promise<
      RemoteStorageOperationResponse<TOperation>
    >
  return { bridge, execute, provider, registry }
}

const successValue = <T>(result: { ok: true; value: T } | { ok: false }): T => {
  if (!result.ok) {
    throw new Error('Expected a successful in-memory provider operation.')
  }
  return result.value
}

describe('in-memory remote-storage provider conformance', () => {
  test('selects a provider root that generic data-source storage can mount and unmount', async () => {
    const { execute, provider } = createHarness()
    const dataSources = createDataSources()
    await dataSources.ready

    const selected = successValue(
      await execute(RemoteStorageProviderOperations.SELECT_ROOT, {
        purpose: 'data-source',
      }),
    )
    if (selected.cancelled) {
      throw new Error('The in-memory root selection was unexpectedly cancelled.')
    }
    const mountedUri = new URI(selected.root.uri)
    await dataSources.add(mountedUri)

    expect(selected.root).toEqual(provider.root)
    expect(dataSources.getAll().map((uri) => uri.toString())).toEqual([provider.root.uri])

    await dataSources.remove(mountedUri)
    expect(dataSources.getAll()).toEqual([])
  })

  test('reads through the filesystem channel and writes through the command bridge', async () => {
    const { execute, provider } = createHarness()
    const resolved = successValue(
      await execute(RemoteStorageProviderOperations.RESOLVE_RESOURCE, {
        uri: `${provider.root.uri}/ro-crate-metadata.json`,
      }),
    )
    const updated = JSON.stringify({ ...baseCrate, license: 'CC-BY-4.0' })

    const write = successValue(
      await execute(RemoteStorageProviderOperations.WRITE_FILE, {
        resource: resolved.identity,
        expectedRevision: resolved.identity.revision,
        contentBase64: Buffer.from(updated).toString('base64'),
      }),
    )

    expect(new TextDecoder().decode(provider.readFile(resolved.identity.path))).toBe(
      updated,
    )
    expect(write.identity.revision).toBe('2')
    expect(write.identity.fileId).toBe(resolved.identity.fileId)
  })

  test('rejects a stale expected revision without changing the file', async () => {
    const { execute, provider } = createHarness()
    const root = provider.root as RemoteStorageRootReference
    const resolved = successValue(
      await execute(RemoteStorageProviderOperations.RESOLVE_RESOURCE, {
        root,
        path: '/ro-crate-metadata.json',
      }),
    )
    provider.writeRemote('/ro-crate-metadata.json', JSON.stringify(baseCrate))

    const result = await execute(RemoteStorageProviderOperations.WRITE_FILE, {
      resource: resolved.identity,
      expectedRevision: resolved.identity.revision,
      contentBase64: Buffer.from('stale content').toString('base64'),
    })

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: RemoteStorageProviderErrorCodes.REVISION_MISMATCH,
        providerId: IN_MEMORY_PROVIDER_ID,
        operation: RemoteStorageProviderOperations.WRITE_FILE,
      },
    })
    expect(new TextDecoder().decode(provider.readFile(resolved.identity.path))).toBe(
      JSON.stringify(baseCrate),
    )
  })

  test('reports a rename while preserving the stable file identity', async () => {
    const { execute, provider } = createHarness()
    const root = provider.root as RemoteStorageRootReference
    const before = successValue(
      await execute(RemoteStorageProviderOperations.RESOLVE_RESOURCE, {
        root,
        path: '/ro-crate-metadata.json',
      }),
    )
    const baseline = successValue(
      await execute(RemoteStorageProviderOperations.GET_CHANGES, { root }),
    )

    provider.rename('/ro-crate-metadata.json', '/metadata-renamed.json')
    const after = successValue(
      await execute(RemoteStorageProviderOperations.RESOLVE_RESOURCE, {
        root,
        fileId: before.identity.fileId,
      }),
    )
    const changes = successValue(
      await execute(RemoteStorageProviderOperations.GET_CHANGES, {
        root,
        cursor: baseline.nextCursor,
      }),
    )

    expect(isSameRemoteResource(before.identity, after.identity)).toBe(true)
    expect(after.identity.path).toBe('/metadata-renamed.json')
    expect(changes.changes).toEqual([
      expect.objectContaining({
        kind: 'renamed',
        previousPath: '/ro-crate-metadata.json',
        previousRevision: before.identity.revision,
        identity: expect.objectContaining({
          fileId: before.identity.fileId,
          path: '/metadata-renamed.json',
        }),
      }),
    ])
  })

  test('publishes remote changes and produces provider-neutral merge-review data', async () => {
    const { execute, provider, registry } = createHarness()
    const root = provider.root as RemoteStorageRootReference
    const baseline = successValue(
      await execute(RemoteStorageProviderOperations.GET_CHANGES, { root }),
    )
    const local = JSON.parse(JSON.stringify(baseCrate)) as typeof baseCrate
    local['@graph'][0].name = 'Locally renamed dataset'
    const remote = JSON.parse(JSON.stringify(baseCrate)) as typeof baseCrate
    remote['@graph'][0].description = 'Remotely updated description'
    provider.writeRemote('/ro-crate-metadata.json', JSON.stringify(remote))

    const page = successValue(
      await execute(RemoteStorageProviderOperations.GET_CHANGES, {
        root,
        cursor: baseline.nextCursor,
      }),
    )
    const reports: RemoteStorageChangePage[] = []
    registry.onDidReportChanges((report) => reports.push(report.page))
    registry.reportChanges({ providerId: IN_MEMORY_PROVIDER_ID, root, page })

    const remoteContent = JSON.parse(
      new TextDecoder().decode(provider.readFile('/ro-crate-metadata.json')),
    ) as typeof baseCrate
    const preview = mergeRemoteRoCrate(baseCrate, local, remoteContent)

    expect(reports).toEqual([page])
    expect(page.changes).toEqual([
      expect.objectContaining({
        kind: 'modified',
        identity: expect.objectContaining({ revision: '2' }),
      }),
    ])
    expect(preview.status).toBe('merged')
    expect(preview.value).toEqual({
      ...baseCrate,
      '@graph': [
        {
          ...baseCrate['@graph'][0],
          name: 'Locally renamed dataset',
          description: 'Remotely updated description',
        },
      ],
    })
    expect(preview.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: '/@graph[@id="./"]/name',
          source: 'local',
        }),
        expect.objectContaining({
          path: '/@graph[@id="./"]/description',
          source: 'remote',
          remoteValue: 'Remotely updated description',
        }),
      ]),
    )
  })

  test('keeps a mounted source recoverable when its provider is removed', async () => {
    const { bridge, provider, registry } = createHarness()
    const dataSources = createDataSources()
    await dataSources.ready
    const mountedUri = new URI(provider.root.uri)
    await dataSources.add(mountedUri)

    registry.unregister({
      providerId: IN_MEMORY_PROVIDER_ID,
      extensionId: IN_MEMORY_EXTENSION_ID,
    })
    const result = await bridge.execute({
      providerId: IN_MEMORY_PROVIDER_ID,
      operation: RemoteStorageProviderOperations.RESOLVE_RESOURCE,
      input: {
        root: provider.root,
        path: '/ro-crate-metadata.json',
      },
    })

    expect(registry.get(IN_MEMORY_PROVIDER_ID)).toBeUndefined()
    expect(dataSources.getAll().map((uri) => uri.toString())).toEqual([provider.root.uri])
    expect(result).toMatchObject({
      ok: false,
      error: { code: RemoteStorageProviderErrorCodes.PROVIDER_UNAVAILABLE },
    })

    registry.register({ provider: provider.registration })
    const recovered = await bridge.execute({
      providerId: IN_MEMORY_PROVIDER_ID,
      operation: RemoteStorageProviderOperations.RESOLVE_RESOURCE,
      input: {
        root: provider.root,
        path: '/ro-crate-metadata.json',
      },
    })
    expect(recovered).toMatchObject({
      ok: true,
      value: {
        identity: { providerId: IN_MEMORY_PROVIDER_ID, fileId: 'metadata-file' },
      },
    })
    expect(dataSources.getAll().map((uri) => uri.toString())).toEqual([provider.root.uri])

    await dataSources.remove(mountedUri)
    expect(dataSources.getAll()).toEqual([])
  })
})
