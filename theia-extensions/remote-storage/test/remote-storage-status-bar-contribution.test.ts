/** @jest-environment jsdom */

// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { StatusBarEntry } from '@theia/core/lib/browser/status-bar/status-bar'
import URI from '@theia/core/lib/common/uri'
import { RemoteStorageProviderRegistry } from '../src/browser/remote-storage-provider-registry'
import {
  ReconnectRemoteStorageProviderCommand,
} from '../src/browser/remote-storage-provider-ui-contribution'
import {
  RefreshRemoteStorageProviderCommand,
  RemoteStorageStatusBarContribution,
} from '../src/browser/remote-storage-status-bar-contribution'
import {
  RemoteStorageOperationInvocation,
  RemoteStorageProviderCapabilities,
  RemoteStorageProviderRegistration,
  ROCKIT_REMOTE_STORAGE_PROVIDER_PROTOCOL_VERSION,
} from '../src/common/remote-storage-provider-protocol'

interface StatusContributionHarness {
  lastCheckedAt: Map<string, number>
  render(): Promise<void>
  refresh(input: { providerId: string }): Promise<void>
}

const provider: RemoteStorageProviderRegistration = {
  id: 'test-storage',
  displayName: 'Test Storage',
  extensionId: 'rockit.test-storage-provider',
  protocolVersion: ROCKIT_REMOTE_STORAGE_PROVIDER_PROTOCOL_VERSION,
  schemes: ['test-storage'],
  capabilities: [
    RemoteStorageProviderCapabilities.FILESYSTEM_READ,
    RemoteStorageProviderCapabilities.STABLE_RESOURCE_IDENTITIES,
    RemoteStorageProviderCapabilities.RESOURCE_REVISIONS,
    RemoteStorageProviderCapabilities.INCREMENTAL_CHANGES,
    RemoteStorageProviderCapabilities.MANUAL_REFRESH,
  ],
  operations: {
    resolveResource: 'test.resolve',
    getChanges: 'test.changes',
    refresh: 'test.refresh',
  },
}

function createFixture() {
  const contribution = new RemoteStorageStatusBarContribution()
  const providers = new RemoteStorageProviderRegistry()
  providers.register({ provider })
  providers.reportConnectionStatus({
    providerId: provider.id,
    status: { state: 'connected', checkedAt: 100 },
  })
  const setElement = jest.fn<Promise<void>, [string, StatusBarEntry]>(async () => {})
  const removeElement = jest.fn<Promise<void>, [string]>(async () => {})
  const executeCommand = jest.fn<
    Promise<unknown>,
    [string, RemoteStorageOperationInvocation]
  >(async () => ({
    ok: true,
    value: {
      status: { state: 'connected', checkedAt: 200 },
      checkedAt: 250,
    },
  }))
  Object.assign(contribution, {
    providers,
    workspaceService: {
      workspace: {
        resource: new URI('test-storage://drive/root-1/Research'),
        name: 'Research',
      },
    },
    dataSources: {
      getAll: () => [new URI('test-storage://drive/root-2/Data')],
    },
    statusBar: { setElement, removeElement },
    commandService: { executeCommand },
  })
  return {
    contribution: contribution as unknown as StatusContributionHarness,
    executeCommand,
    providers,
    removeElement,
    setElement,
  }
}

describe('RemoteStorageStatusBarContribution', () => {
  test('renders provider-neutral status and last successful check time', async () => {
    const fixture = createFixture()
    fixture.contribution.lastCheckedAt.set(provider.id, 200)

    await fixture.contribution.render()

    const entry = fixture.setElement.mock.calls[0][1]
    expect(entry.text).toContain('Test Storage: Research')
    expect(entry.text).toContain('$(refresh)')
    expect(entry.command).toBe(RefreshRemoteStorageProviderCommand.id)
    expect(entry.tooltip).toContain('Last checked')
  })

  test('shows progress in core and asks the plugin to refresh every mounted URI', async () => {
    const fixture = createFixture()

    await fixture.contribution.refresh({ providerId: provider.id })

    expect(fixture.executeCommand).toHaveBeenCalledWith(
      'rockit.remoteStorage.executeOperation',
      {
        providerId: provider.id,
        operation: 'refresh',
        input: {
          uris: [
            'test-storage://drive/root-1/Research',
            'test-storage://drive/root-2/Data',
          ],
        },
      },
    )
    expect(
      fixture.setElement.mock.calls.some(([, entry]) =>
        entry.text.includes('$(sync~spin)'),
      ),
    ).toBe(true)
    expect(fixture.contribution.lastCheckedAt.get(provider.id)).toBe(250)
  })

  test('renders provider-owned errors without Drive-specific status code', async () => {
    const fixture = createFixture()
    fixture.executeCommand.mockResolvedValueOnce({
      ok: false,
      error: {
        type: 'remote-storage-provider-error',
        code: 'authentication-expired',
        message: 'Provider token expired.',
      },
    })

    await fixture.contribution.refresh({ providerId: provider.id })

    const calls = fixture.setElement.mock.calls
    const entry = calls[calls.length - 1][1]
    expect(entry.text).toContain('sign in required')
    expect(entry.tooltip).toContain('Provider token expired.')
    expect(entry.command).toBe(ReconnectRemoteStorageProviderCommand.id)
  })

  test('retries a refresh error without sending the user through sign-in', async () => {
    const fixture = createFixture()
    fixture.executeCommand.mockResolvedValueOnce({
      ok: false,
      error: {
        type: 'remote-storage-provider-error',
        code: 'temporarily-unavailable',
        message: 'The selected root is not being watched yet.',
        retryable: true,
      },
    })

    await fixture.contribution.refresh({ providerId: provider.id })

    const calls = fixture.setElement.mock.calls
    const entry = calls[calls.length - 1][1]
    expect(entry.text).toContain('connection problem')
    expect(entry.tooltip).toContain('retry the refresh')
    expect(entry.command).toBe(RefreshRemoteStorageProviderCommand.id)
  })
})
