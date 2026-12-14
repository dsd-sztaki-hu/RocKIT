// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { RemoteStorageProviderRegistry } from '../src/browser/remote-storage-provider-registry'
import {
  RemoteStorageChangesReport,
  RemoteStorageProviderCapabilities,
  RemoteStorageProviderCommands,
  RemoteStorageProviderRegistration,
  ROCKIT_REMOTE_STORAGE_PROVIDER_PROTOCOL_VERSION,
} from '../src/common/remote-storage-provider-protocol'

const minimalProvider = (
  overrides: Partial<RemoteStorageProviderRegistration> = {},
): RemoteStorageProviderRegistration => ({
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
  operations: {
    resolveResource: 'rockit.testStorage.resolveResource',
  },
  ...overrides,
})

const fullProvider = (): RemoteStorageProviderRegistration => ({
  ...minimalProvider(),
  capabilities: [
    RemoteStorageProviderCapabilities.AUTHENTICATION,
    RemoteStorageProviderCapabilities.ACCOUNT_SWITCHING,
    RemoteStorageProviderCapabilities.ROOT_SELECTION,
    RemoteStorageProviderCapabilities.FILESYSTEM_READ,
    RemoteStorageProviderCapabilities.FILESYSTEM_WRITE,
    RemoteStorageProviderCapabilities.FILESYSTEM_RENAME,
    RemoteStorageProviderCapabilities.FILESYSTEM_DELETE,
    RemoteStorageProviderCapabilities.STABLE_RESOURCE_IDENTITIES,
    RemoteStorageProviderCapabilities.RESOURCE_REVISIONS,
    RemoteStorageProviderCapabilities.INCREMENTAL_CHANGES,
    RemoteStorageProviderCapabilities.MANUAL_REFRESH,
    RemoteStorageProviderCapabilities.EXPECTED_REVISION_WRITES,
  ],
  operations: {
    connect: 'rockit.testStorage.connect',
    disconnect: 'rockit.testStorage.disconnect',
    getConnectionStatus: 'rockit.testStorage.getConnectionStatus',
    selectRoot: 'rockit.testStorage.selectRoot',
    resolveResource: 'rockit.testStorage.resolveResource',
    getChanges: 'rockit.testStorage.getChanges',
    refresh: 'rockit.testStorage.refresh',
    writeFile: 'rockit.testStorage.writeFile',
  },
})

describe('RemoteStorageProviderRegistry', () => {
  test('registers, normalizes, lists, and looks up providers without leaking state', () => {
    const registry = new RemoteStorageProviderRegistry()
    const changes: string[] = []
    registry.onDidChangeProviders((event) =>
      changes.push(`${event.type}:${event.provider.id}`),
    )
    const provider = minimalProvider({
      displayName: ' Test Storage ',
      schemes: ['TEST-STORAGE'],
    })

    const registered = registry.register({ provider })
    provider.operations.resolveResource = 'changed.command'
    provider.capabilities.length = 0
    registered.schemes[0] = 'changed'

    expect(registry.list()).toEqual([minimalProvider()])
    expect(registry.getByScheme('TEST-STORAGE')).toEqual(minimalProvider())
    expect(changes).toEqual(['registered:test-storage'])
  })

  test('allows replacement and unregistration only by the owning extension', () => {
    const registry = new RemoteStorageProviderRegistry()
    registry.register({ provider: minimalProvider() })

    registry.register({
      provider: minimalProvider({ displayName: 'Updated Test Storage' }),
    })
    expect(registry.get('test-storage')?.displayName).toBe('Updated Test Storage')

    expect(() =>
      registry.register({
        provider: minimalProvider({ extensionId: 'example.other-provider' }),
      }),
    ).toThrow("already registered by 'rockit.test-storage-provider'")
    expect(() =>
      registry.unregister({
        providerId: 'test-storage',
        extensionId: 'example.other-provider',
      }),
    ).toThrow("owned by 'rockit.test-storage-provider'")
    expect(
      registry.unregister({
        providerId: 'test-storage',
        extensionId: 'rockit.test-storage-provider',
      }),
    ).toBe(true)
    expect(registry.list()).toEqual([])
  })

  test('protects provider ids and URI schemes from conflicting extensions', () => {
    const registry = new RemoteStorageProviderRegistry()
    registry.register({ provider: minimalProvider() })

    expect(() =>
      registry.register({
        provider: minimalProvider({
          id: 'other-storage',
          extensionId: 'rockit.other-storage-provider',
          schemes: ['test-storage'],
        }),
      }),
    ).toThrow("scheme 'test-storage' is already registered by 'test-storage'")
    expect(() =>
      new RemoteStorageProviderRegistry().register({
        provider: minimalProvider({ id: 'Invalid Provider' }),
      }),
    ).toThrow('Invalid remote storage provider id')
    expect(() =>
      new RemoteStorageProviderRegistry().register({
        provider: minimalProvider({ extensionId: 'missing-publisher' }),
      }),
    ).toThrow('Invalid remote storage provider extension id')
    expect(() =>
      new RemoteStorageProviderRegistry().register({
        provider: minimalProvider({ schemes: ['1invalid'] }),
      }),
    ).toThrow("invalid scheme '1invalid'")
    expect(() =>
      new RemoteStorageProviderRegistry().register({
        provider: minimalProvider({ protocolVersion: '2.0' }),
      }),
    ).toThrow("Unsupported remote storage provider protocol version '2.0'")
  })

  test('validates capabilities and their required operations', () => {
    const register = (provider: RemoteStorageProviderRegistration) =>
      new RemoteStorageProviderRegistry().register({ provider })

    expect(() =>
      register(
        minimalProvider({
          capabilities: [
            ...minimalProvider().capabilities,
            'invented-capability' as never,
          ],
        }),
      ),
    ).toThrow("unknown capability 'invented-capability'")
    expect(() =>
      register(
        minimalProvider({
          capabilities: [
            RemoteStorageProviderCapabilities.STABLE_RESOURCE_IDENTITIES,
            RemoteStorageProviderCapabilities.RESOURCE_REVISIONS,
          ],
        }),
      ),
    ).toThrow("requires capability 'filesystem-read'")
    expect(() =>
      register(
        minimalProvider({
          capabilities: [
            ...minimalProvider().capabilities,
            RemoteStorageProviderCapabilities.AUTHENTICATION,
          ],
        }),
      ),
    ).toThrow("requires operation 'connect'")
    expect(() =>
      register(
        minimalProvider({
          capabilities: [
            ...minimalProvider().capabilities,
            RemoteStorageProviderCapabilities.FILESYSTEM_WRITE,
          ],
        }),
      ),
    ).toThrow("requires capability 'expected-revision-writes'")
    expect(() =>
      register(
        minimalProvider({
          operations: {
            resolveResource: 'not a command',
          },
        }),
      ),
    ).toThrow("invalid command for 'resolveResource'")
    expect(() =>
      register(
        minimalProvider({
          operations: {
            resolveResource: RemoteStorageProviderCommands.REGISTER,
          },
        }),
      ),
    ).toThrow("invalid command for 'resolveResource'")
    expect(() =>
      register({
        ...minimalProvider(),
        operations: {
          resolveResource: 'rockit.testStorage.same',
          selectRoot: 'rockit.testStorage.same',
        },
        capabilities: [
          ...minimalProvider().capabilities,
          RemoteStorageProviderCapabilities.ROOT_SELECTION,
        ],
      }),
    ).toThrow('reuses an operation command id')

    expect(register(fullProvider())).toEqual(fullProvider())
  })

  test('stores and publishes validated connection reports', () => {
    const registry = new RemoteStorageProviderRegistry()
    registry.register({ provider: fullProvider() })
    const reports: unknown[] = []
    registry.onDidReportConnectionStatus((report) => reports.push(report))

    const status = {
      state: 'connected' as const,
      account: { id: 'account-1', displayName: 'Test Account' },
      checkedAt: 1_794_398_400_000,
    }
    registry.reportConnectionStatus({ providerId: 'test-storage', status })
    status.account.displayName = 'Changed'

    expect(registry.getConnectionStatus('test-storage')).toEqual({
      ...status,
      account: { id: 'account-1', displayName: 'Test Account' },
    })
    expect(reports).toEqual([
      {
        providerId: 'test-storage',
        status: {
          state: 'connected',
          account: { id: 'account-1', displayName: 'Test Account' },
          checkedAt: 1_794_398_400_000,
        },
      },
    ])
    expect(() =>
      registry.reportConnectionStatus({
        providerId: 'missing-storage',
        status: { state: 'connected' },
      }),
    ).toThrow("provider 'missing-storage' is not registered")
  })

  test('publishes only changes scoped to the registered provider and root', () => {
    const registry = new RemoteStorageProviderRegistry()
    registry.register({ provider: fullProvider() })
    const reports: RemoteStorageChangesReport[] = []
    registry.onDidReportChanges((report) => reports.push(report))
    const report: RemoteStorageChangesReport = {
      providerId: 'test-storage',
      root: {
        providerId: 'test-storage',
        accountId: 'account-1',
        rootId: 'root-1',
      },
      page: {
        changes: [
          {
            kind: 'modified',
            identity: {
              providerId: 'test-storage',
              accountId: 'account-1',
              rootId: 'root-1',
              fileId: 'file-1',
              revision: '2',
              path: '/metadata.json',
            },
            resourceKind: 'file',
            previousRevision: '1',
          },
        ],
        nextCursor: 'cursor-2',
        checkedAt: 1_794_398_400_000,
      },
    }

    registry.reportChanges(report)
    report.page.nextCursor = 'changed'
    expect(reports[0].page.nextCursor).toBe('cursor-2')

    expect(() =>
      registry.reportChanges({
        ...report,
        page: {
          ...report.page,
          changes: [
            {
              ...report.page.changes[0],
              identity: {
                ...report.page.changes[0].identity,
                rootId: 'another-root',
              },
            },
          ],
        },
      }),
    ).toThrow('reported a change outside its root scope')
  })
})
