/** @jest-environment jsdom */

// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'
import { RemoteStorageChangeMonitor } from '../src/browser/remote-storage-change-monitor'
import { RemoteStorageProviderRegistry } from '../src/browser/remote-storage-provider-registry'
import {
  RemoteStorageProviderCapabilities,
  RemoteStorageProviderOperations,
  ROCKIT_REMOTE_STORAGE_PROVIDER_PROTOCOL_VERSION,
} from '../src/common/remote-storage-provider-protocol'

const workspace = new URI('testremote://storage/root/Dataset')
const remoteIdentity = {
  providerId: 'test-provider',
  rootId: 'root',
  fileId: 'metadata',
  revision: 'r2',
  path: '/ro-crate-metadata.json',
}
const preview = {
  status: 'merged' as const,
  metadataJson: '{"@graph":[]}',
  revision: 'r2',
  localChangeCount: 1,
  remoteChangeCount: 1,
  changes: [
    {
      path: '/@graph[@id="./"]/description',
      entityId: './',
      property: 'description',
      kind: 'modified' as const,
      source: 'remote' as const,
      baseValue: 'Before',
      remoteValue: 'After',
      resultValue: 'After',
    },
  ],
}

function createMonitor() {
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
        RemoteStorageProviderCapabilities.STABLE_RESOURCE_IDENTITIES,
        RemoteStorageProviderCapabilities.RESOURCE_REVISIONS,
      ],
      operations: {
        [RemoteStorageProviderOperations.RESOLVE_RESOURCE]:
          'test-provider.resolve-resource',
      },
    },
  })
  const monitor = new RemoteStorageChangeMonitor() as any
  Object.assign(monitor, {
    providers,
    workspaceService: { workspace: { resource: workspace } },
    mergeService: { preview: jest.fn(async () => preview) },
    remoteReloadService: { reload: jest.fn(async () => undefined) },
    changesReviewService: {
      current: undefined,
      showReview: jest.fn(async () => undefined),
      reopen: jest.fn(async () => undefined),
    },
    messageService: {
      warn: jest.fn(async () => 'Review merge'),
      info: jest.fn(async () => undefined),
      error: jest.fn(async () => undefined),
    },
    appStateService: {
      roCrate: { '@graph': [] },
      getRoCrateSnapshotJson: jest.fn(() => '{"@graph":[]}'),
      isRoCrateDirty: jest.fn(() => true),
    },
    preferences: { 'rockit.remoteStorage.remoteMetadataAction': 'prompt' },
    preferenceService: { set: jest.fn(async () => undefined) },
    revisionService: {
      acceptedIdentity: jest.fn(async () => undefined),
      currentIdentity: jest.fn(async () => remoteIdentity),
      observeLoaded: jest.fn(async () => remoteIdentity),
      acceptEquivalent: jest.fn(async () => remoteIdentity),
    },
  })
  return monitor
}

describe('RemoteStorageChangeMonitor', () => {
  test('routes a provider metadata report into generic merge review', async () => {
    const monitor = createMonitor()
    monitor.handleReport({
      providerId: 'test-provider',
      root: { providerId: 'test-provider', rootId: 'root' },
      page: {
        nextCursor: 'cursor-2',
        checkedAt: 1,
        changes: [
          {
            kind: 'modified',
            resourceKind: 'file',
            identity: remoteIdentity,
          },
        ],
      },
    })
    await monitor.activeCheck

    expect(monitor.mergeService.preview).toHaveBeenCalled()
    expect(monitor.changesReviewService.showReview).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'test-provider',
        providerLabel: 'Test Provider',
        metadataUri: 'testremote://storage/root/Dataset/ro-crate-metadata.json',
        preview,
      }),
    )
  })

  test('ignores a provider report for the already accepted revision', async () => {
    const monitor = createMonitor()
    monitor.revisionService.acceptedIdentity.mockResolvedValue(remoteIdentity)
    await monitor.reviewChange(workspace, 'test-provider', 'Test Provider', 'r2')

    expect(monitor.messageService.warn).not.toHaveBeenCalled()
    expect(monitor.mergeService.preview).not.toHaveBeenCalled()
  })

  test('silently accepts a newer revision whose changes are already local', async () => {
    const monitor = createMonitor()
    monitor.mergeService.preview.mockResolvedValue({
      ...preview,
      changes: preview.changes.map((change) => ({
        ...change,
        source: 'both',
        localValue: change.remoteValue,
      })),
    })

    await monitor.reviewChange(workspace, 'test-provider', 'Test Provider', 'r2')

    expect(monitor.revisionService.acceptEquivalent).toHaveBeenCalledWith(
      new URI(
        'testremote://storage/root/Dataset/ro-crate-metadata.json',
      ),
      'r2',
    )
    expect(monitor.messageService.warn).not.toHaveBeenCalled()
    expect(monitor.changesReviewService.showReview).not.toHaveBeenCalled()
  })
})
