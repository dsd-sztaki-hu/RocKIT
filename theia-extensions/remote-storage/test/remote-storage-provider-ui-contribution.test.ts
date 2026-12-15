/** @jest-environment jsdom */

// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'
import { DataSourceTypeRegistry } from 'data-sources/lib/browser'
import { RemoteStorageProviderRegistry } from '../src/browser/remote-storage-provider-registry'
import {
  OpenFromRemoteMenu,
  RemoteStorageProviderUiContribution,
} from '../src/browser/remote-storage-provider-ui-contribution'
import { RemoteWorkspaceProviderRegistry } from '../src/browser/remote-workspace-provider-registry'
import {
  RemoteStorageOperationInvocation,
  RemoteStorageProviderCapabilities,
  RemoteStorageProviderCommands,
  RemoteStorageProviderRegistration,
  ROCKIT_REMOTE_STORAGE_PROVIDER_PROTOCOL_VERSION,
} from '../src/common/remote-storage-provider-protocol'

interface UiContributionHarness {
  onStart(): void
  onStop(): void
  registerCommands(commands: unknown): void
  registerMenus(menus: unknown): void
  openRoot(input: {
    providerId: string
    purpose: 'workspace' | 'data-source'
    forceAccountSelection?: boolean
  }): Promise<void>
}

const provider: RemoteStorageProviderRegistration = {
  id: 'test-storage',
  displayName: 'Test Storage',
  extensionId: 'rockit.test-storage-provider',
  protocolVersion: ROCKIT_REMOTE_STORAGE_PROVIDER_PROTOCOL_VERSION,
  schemes: ['test-storage'],
  capabilities: [
    RemoteStorageProviderCapabilities.AUTHENTICATION,
    RemoteStorageProviderCapabilities.ROOT_SELECTION,
    RemoteStorageProviderCapabilities.FILESYSTEM_READ,
    RemoteStorageProviderCapabilities.STABLE_RESOURCE_IDENTITIES,
    RemoteStorageProviderCapabilities.RESOURCE_REVISIONS,
  ],
  operations: {
    connect: 'test.connect',
    disconnect: 'test.disconnect',
    getConnectionStatus: 'test.status',
    selectRoot: 'test.selectRoot',
    resolveResource: 'test.resolve',
  },
}

function createFixture() {
  const contribution = new RemoteStorageProviderUiContribution()
  const providers = new RemoteStorageProviderRegistry()
  providers.register({ provider })
  const dataSourceTypes = new DataSourceTypeRegistry()
  const add = jest.fn(async () => undefined)
  const openWorkspace = jest.fn(async () => undefined)
  const close = jest.fn(async () => undefined)
  const info = jest.fn()
  const error = jest.fn()
  const executeCommand = jest.fn<
    Promise<unknown>,
    [string, RemoteStorageOperationInvocation]
  >(async (commandId, invocation) => {
    expect(commandId).toBe(RemoteStorageProviderCommands.EXECUTE)
    if (invocation.operation === 'connect') {
      return { ok: true, value: { state: 'connected', account: { id: 'a-1' } } }
    }
    if (invocation.operation === 'selectRoot') {
      return {
        ok: true,
        value: {
          cancelled: false,
          root: {
            providerId: provider.id,
            accountId: 'a-1',
            rootId: 'root-1',
            name: 'Research',
            uri: 'test-storage://drive/root-1/Research',
          },
        },
      }
    }
    return { ok: true, value: { state: 'disconnected' } }
  })
  Object.assign(contribution, {
    providers,
    workspaceProviders: new RemoteWorkspaceProviderRegistry(),
    commandService: { executeCommand },
    dataSources: { add, getAll: () => [] },
    dataSourceTypes,
    workspaceService: {
      opened: false,
      workspace: undefined,
      openWorkspace,
      close,
    },
    appState: {
      roCrate: undefined,
      ignoreList: [],
      isRoCrateDirty: () => false,
      isIgnoreListDirty: () => false,
    },
    loadMask: {
      show: () => ({ dispose: jest.fn() }),
    },
    messages: { info, error },
  })
  return {
    add,
    close,
    contribution: contribution as unknown as UiContributionHarness,
    dataSourceTypes,
    error,
    executeCommand,
    info,
    openWorkspace,
    providers,
  }
}

describe('RemoteStorageProviderUiContribution', () => {
  test('discovers root-selecting plugins for the generic data-source picker', () => {
    const fixture = createFixture()
    fixture.contribution.onStart()

    expect(fixture.dataSourceTypes.getAll()).toEqual([
      expect.objectContaining({
        id: provider.id,
        label: '$(cloud) Test Storage',
      }),
    ])
    fixture.providers.unregister({
      providerId: provider.id,
      extensionId: provider.extensionId,
    })
    expect(fixture.dataSourceTypes.getAll()).toEqual([])
    fixture.contribution.onStop()
  })

  test('links the provider-neutral remote menu into File', () => {
    const fixture = createFixture()
    const menus = {
      registerSubmenu: jest.fn(() => ({ dispose: jest.fn() })),
      linkCompoundMenuNode: jest.fn(() => ({ dispose: jest.fn() })),
    }
    fixture.contribution.registerMenus(menus)

    expect(menus.registerSubmenu).toHaveBeenCalledWith(
      OpenFromRemoteMenu,
      'Open from Remote',
    )
    expect(menus.linkCompoundMenuNode).toHaveBeenCalledWith({
      newParentPath: ['menubar', '1_file', '2_open'],
      submenuPath: OpenFromRemoteMenu,
      order: 'a30',
    })
  })

  test('keeps authorization and folder selection in the provider, then mounts generically', async () => {
    const fixture = createFixture()

    await fixture.contribution.openRoot({
      providerId: provider.id,
      purpose: 'data-source',
    })
    expect(
      fixture.executeCommand.mock.calls.map(([, invocation]) => invocation.operation),
    ).toEqual(['connect', 'selectRoot'])
    expect(fixture.add).toHaveBeenCalledWith(
      new URI('test-storage://drive/root-1/Research'),
    )
    expect(fixture.info).toHaveBeenCalledWith('Added Test Storage data source: Research')

    fixture.executeCommand.mockClear()
    await fixture.contribution.openRoot({
      providerId: provider.id,
      purpose: 'workspace',
      forceAccountSelection: true,
    })
    expect(fixture.executeCommand.mock.calls[0][1].input).toEqual({
      forceAccountSelection: true,
    })
    expect(fixture.openWorkspace).toHaveBeenCalledWith(
      new URI('test-storage://drive/root-1/Research'),
      { preserveWindow: false },
    )
  })

  test('shows provider errors through generic notifications without parsing them', async () => {
    const fixture = createFixture()
    fixture.executeCommand.mockResolvedValueOnce({
      ok: false,
      error: {
        type: 'remote-storage-provider-error',
        code: 'authorization-denied',
        message: 'Drive-specific authorization detail.',
      },
    })

    await fixture.contribution.openRoot({
      providerId: provider.id,
      purpose: 'data-source',
    })

    expect(fixture.error).toHaveBeenCalledWith(
      'Could not open Test Storage. Drive-specific authorization detail.',
    )
    expect(fixture.add).not.toHaveBeenCalled()
  })
})
