// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import {
  Command,
  CommandHandler,
  CommandRegistry,
  CommandService,
} from '@theia/core/lib/common'
import { RemoteStorageProviderCommandBridge } from '../src/browser/remote-storage-provider-command-bridge'
import { RemoteStorageProviderRegistry } from '../src/browser/remote-storage-provider-registry'
import {
  RemoteStorageProviderCapabilities,
  RemoteStorageProviderCommands,
  RemoteStorageProviderErrorCodes,
  RemoteStorageProviderRegistration,
  ROCKIT_REMOTE_STORAGE_PROVIDER_PROTOCOL_VERSION,
} from '../src/common/remote-storage-provider-protocol'

const provider = (): RemoteStorageProviderRegistration => ({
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
})

const resolveInvocation = () => ({
  providerId: 'test-storage',
  operation: 'resolveResource' as const,
  input: {
    root: {
      providerId: 'test-storage',
      rootId: 'root-1',
    },
    path: '/metadata.json',
  },
})

const createBridge = () => {
  const registry = new RemoteStorageProviderRegistry()
  registry.register({ provider: provider() })
  const commandService = {
    executeCommand: jest.fn(),
  } as unknown as CommandService
  return {
    bridge: new RemoteStorageProviderCommandBridge(registry, commandService),
    commandService,
    registry,
  }
}

describe('RemoteStorageProviderCommandBridge', () => {
  test('registers every application-owned protocol command', () => {
    const { bridge } = createBridge()
    const handlers = new Map<string, CommandHandler>()
    const commands = {
      registerCommand: (command: Command, handler?: CommandHandler) => {
        if (handler) {
          handlers.set(command.id, handler)
        }
      },
    } as unknown as CommandRegistry

    bridge.registerCommands(commands)

    expect(Array.from(handlers.keys())).toEqual(
      Object.values(RemoteStorageProviderCommands),
    )
  })

  test('routes registration, listing, reporting, and unregistration commands', () => {
    const registry = new RemoteStorageProviderRegistry()
    const commandService = {
      executeCommand: jest.fn(),
    } as unknown as CommandService
    const bridge = new RemoteStorageProviderCommandBridge(registry, commandService)
    const handlers = new Map<string, CommandHandler>()
    const commands = {
      registerCommand: (command: Command, handler?: CommandHandler) => {
        if (handler) {
          handlers.set(command.id, handler)
        }
      },
    } as unknown as CommandRegistry
    bridge.registerCommands(commands)
    const statuses: unknown[] = []
    registry.onDidReportConnectionStatus((report) => statuses.push(report))

    handlers.get(RemoteStorageProviderCommands.REGISTER)?.execute({
      provider: provider(),
    })
    expect(handlers.get(RemoteStorageProviderCommands.LIST)?.execute()).toEqual([
      provider(),
    ])
    handlers.get(RemoteStorageProviderCommands.REPORT_CONNECTION_STATUS)?.execute({
      providerId: 'test-storage',
      status: { state: 'connected' },
    })
    expect(statuses).toEqual([
      { providerId: 'test-storage', status: { state: 'connected' } },
    ])
    expect(
      handlers.get(RemoteStorageProviderCommands.UNREGISTER)?.execute({
        providerId: 'test-storage',
        extensionId: 'rockit.test-storage-provider',
      }),
    ).toBe(true)
  })

  test('dispatches an operation through its provider-owned command', async () => {
    const { bridge, commandService } = createBridge()
    const response = {
      ok: true as const,
      value: {
        identity: {
          providerId: 'test-storage',
          rootId: 'root-1',
          fileId: 'file-1',
          revision: '1',
          path: '/metadata.json',
        },
        kind: 'file' as const,
        name: 'metadata.json',
      },
    }
    jest.mocked(commandService.executeCommand).mockResolvedValue(response)

    await expect(bridge.execute(resolveInvocation())).resolves.toEqual(response)
    expect(commandService.executeCommand).toHaveBeenCalledWith(
      'rockit.testStorage.resolveResource',
      resolveInvocation().input,
    )
  })

  test('returns structured errors for unavailable, unsupported, and cross-provider calls', async () => {
    const { bridge } = createBridge()

    await expect(
      bridge.execute({ ...resolveInvocation(), providerId: 'missing-storage' }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: RemoteStorageProviderErrorCodes.PROVIDER_UNAVAILABLE },
    })
    await expect(
      bridge.execute({
        providerId: 'test-storage',
        operation: 'connect',
        input: {},
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: RemoteStorageProviderErrorCodes.UNSUPPORTED },
    })
    await expect(
      bridge.execute({
        ...resolveInvocation(),
        input: {
          ...resolveInvocation().input,
          root: { providerId: 'other-storage', rootId: 'root-1' },
        },
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: RemoteStorageProviderErrorCodes.INVALID_REQUEST },
    })
  })

  test('normalizes provider errors and rejects malformed command results', async () => {
    const { bridge, commandService } = createBridge()
    jest.mocked(commandService.executeCommand).mockResolvedValueOnce({
      ok: false,
      error: {
        type: 'remote-storage-provider-error',
        code: RemoteStorageProviderErrorCodes.NOT_FOUND,
        message: 'Resource not found.',
      },
    })

    await expect(bridge.execute(resolveInvocation())).resolves.toEqual({
      ok: false,
      error: {
        type: 'remote-storage-provider-error',
        code: RemoteStorageProviderErrorCodes.NOT_FOUND,
        message: 'Resource not found.',
        providerId: 'test-storage',
        operation: 'resolveResource',
      },
    })

    jest
      .mocked(commandService.executeCommand)
      .mockResolvedValueOnce({ value: 'missing ok' })
    await expect(bridge.execute(resolveInvocation())).resolves.toMatchObject({
      ok: false,
      error: { code: RemoteStorageProviderErrorCodes.INTERNAL },
    })

    jest
      .mocked(commandService.executeCommand)
      .mockRejectedValueOnce(new Error('Provider command crashed.'))
    await expect(bridge.execute(resolveInvocation())).resolves.toMatchObject({
      ok: false,
      error: {
        code: RemoteStorageProviderErrorCodes.INTERNAL,
        message: 'Provider command crashed.',
      },
    })
  })
})
