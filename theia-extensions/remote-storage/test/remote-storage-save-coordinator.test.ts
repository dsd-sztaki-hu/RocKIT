// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'
import { GoogleDriveRemoteWorkspaceProvider } from '../src/browser/google-drive-remote-workspace-provider'
import { RemoteStorageSaveCoordinatorImpl } from '../src/browser/remote-storage-save-coordinator'
import { RemoteWorkspaceProviderRegistry } from '../src/browser/remote-workspace-provider-registry'
import {
  REMOTE_STORAGE_SAVE_MERGED_MARKER,
  REMOTE_STORAGE_SAVE_RELOADED_MARKER,
} from '../src/common/remote-storage-save'

const createCoordinator = (
  registry: RemoteWorkspaceProviderRegistry,
): RemoteStorageSaveCoordinatorImpl => {
  const coordinator = new RemoteStorageSaveCoordinatorImpl()
  ;(
    coordinator as unknown as {
      remoteProviders: RemoteWorkspaceProviderRegistry
    }
  ).remoteProviders = registry
  return coordinator
}

describe('RemoteStorageSaveCoordinator', () => {
  const resource = new URI('gdrive://drive/1AbC/Dataset/ro-crate-metadata.json')

  test('prepares a save using the registered provider identity', async () => {
    const registry = new RemoteWorkspaceProviderRegistry()
    registry.register(GoogleDriveRemoteWorkspaceProvider)
    const coordinator = createCoordinator(registry)

    expect(coordinator.handles(resource)).toBe(true)
    expect(coordinator.handles(new URI('file:///tmp/Dataset'))).toBe(false)
    expect(coordinator.target(resource)).toEqual({
      providerId: 'google-drive',
      providerLabel: 'Google Drive',
    })
    await expect(coordinator.prepareSave(resource, '{"@graph":[]}')).resolves.toEqual({
      providerId: 'google-drive',
      providerLabel: 'Google Drive',
      resource: resource.toString(),
      content: '{"@graph":[]}',
    })
  })

  test.each([
    [REMOTE_STORAGE_SAVE_MERGED_MARKER, 'merged'],
    [REMOTE_STORAGE_SAVE_RELOADED_MARKER, 'reloaded'],
  ] as const)('normalizes the %s filesystem outcome', async (marker, status) => {
    const registry = new RemoteWorkspaceProviderRegistry()
    registry.register(GoogleDriveRemoteWorkspaceProvider)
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
    const registration = registry.register(GoogleDriveRemoteWorkspaceProvider)
    const coordinator = createCoordinator(registry)
    const failure = new Error('network unavailable')

    await expect(
      coordinator.completeSave(resource, { status: 'failed', error: failure }),
    ).resolves.toEqual({ status: 'failed', error: failure })

    registration.dispose()
    expect(coordinator.handles(resource)).toBe(true)
    await expect(coordinator.prepareSave(resource, '{}')).rejects.toThrow(
      'Google Drive remote storage provider',
    )
  })
})
