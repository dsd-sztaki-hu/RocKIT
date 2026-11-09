// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { MessageService } from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { AppStateService } from 'app-state/lib/browser/state/app-state-service'
import { GoogleDriveRemoteChangeMonitor } from '../src/browser/google-drive-remote-change-monitor'
import { GoogleDriveRemoteReloadService } from '../src/browser/google-drive-remote-reload-service'
import { GoogleDriveOAuthServer } from '../src/common/google-drive-oauth-protocol'

const WORKSPACE = new URI('gdrive://drive/1AbC/Dataset')

const createMonitor = (
  choice: string | undefined = 'Review merge',
  dirty = true,
  action: 'prompt' | 'merge' = 'prompt',
) => {
  const driveServer = {
    getRemoteChange: jest.fn(async () => ({
      name: 'ro-crate-metadata.json',
      modifiedTime: '2026-11-03T10:00:00Z',
      revision: 'version:2',
    })),
    previewMetadataMerge: jest.fn(async () => ({
      status: 'merged' as const,
      metadataJson: '{"@graph":[]}',
      revision: 'version:2',
      localChangeCount: 1,
      remoteChangeCount: 1,
    })),
    acceptMetadataMergePreview: jest.fn(async () => undefined),
  } as unknown as jest.Mocked<GoogleDriveOAuthServer>
  const remoteReloadService = {
    reload: jest.fn(async () => undefined),
    previewMerge: jest.fn(async (
      _workspaceUri: string,
      _metadataJson: string,
      _expectedCrate: Record<string, unknown>,
    ) => undefined),
  } as jest.Mocked<GoogleDriveRemoteReloadService>
  const messageService = {
    warn: jest.fn(async () => choice),
    info: jest.fn(async () => undefined),
    error: jest.fn(async () => undefined),
  } as unknown as jest.Mocked<MessageService>
  const monitor = new GoogleDriveRemoteChangeMonitor()
  const preferenceService = { set: jest.fn(async () => undefined) }
  const appStateService = {
    roCrate: { '@graph': [] },
    getRoCrateSnapshotJson: jest.fn(() => '{"@graph":[{"@id":"./","name":"Original"}]}'),
    isRoCrateDirty: jest.fn(() => dirty),
  } as unknown as AppStateService
  ;(
    monitor as unknown as { driveServer: GoogleDriveOAuthServer }
  ).driveServer = driveServer
  ;(
    monitor as unknown as {
      remoteReloadService: GoogleDriveRemoteReloadService
    }
  ).remoteReloadService = remoteReloadService
  ;(
    monitor as unknown as { messageService: MessageService }
  ).messageService = messageService
  ;(
    monitor as unknown as { appStateService: AppStateService }
  ).appStateService = appStateService
  ;(monitor as any).preferences = {
    'rockit.googleDrive.remoteMetadataAction': action,
  }
  ;(monitor as any).preferenceService = preferenceService
  return {
    appStateService,
    driveServer,
    messageService,
    monitor,
    preferenceService,
    remoteReloadService,
  }
}

describe('GoogleDriveRemoteChangeMonitor', () => {
  test('previews the merged crate without uploading it', async () => {
    const { appStateService, driveServer, messageService, monitor, remoteReloadService } =
      createMonitor('Review merge')

    await monitor.check(WORKSPACE)
    await monitor.check(WORKSPACE)

    expect(driveServer.getRemoteChange).toHaveBeenCalledTimes(2)
    expect(messageService.warn).toHaveBeenCalledTimes(1)
    expect(remoteReloadService.reload).not.toHaveBeenCalled()
    expect(driveServer.previewMetadataMerge).toHaveBeenCalledWith(
      'gdrive://drive/1AbC/Dataset/ro-crate-metadata.json',
      new TextEncoder().encode(JSON.stringify(appStateService.roCrate)),
      new TextEncoder().encode(appStateService.getRoCrateSnapshotJson()!),
    )
    expect(remoteReloadService.previewMerge).toHaveBeenCalledWith(
      WORKSPACE.toString(),
      '{"@graph":[]}',
      appStateService.roCrate,
    )
    expect(driveServer.acceptMetadataMergePreview).toHaveBeenCalledWith(
      'gdrive://drive/1AbC/Dataset/ro-crate-metadata.json',
      'version:2',
    )
  })

  test('reloads application state when the user accepts the remote revision', async () => {
    const { messageService, monitor, remoteReloadService } = createMonitor(
      'Discard & reload',
    )

    await monitor.check(WORKSPACE)

    expect(remoteReloadService.reload).toHaveBeenCalledTimes(1)
    expect(messageService.info).toHaveBeenCalledWith(
      'Reloaded the newer Google Drive metadata.',
      { timeout: 4000 },
    )
  })

  test('does not notify when Drive still has the loaded revision', async () => {
    const { driveServer, messageService, monitor } = createMonitor()
    driveServer.getRemoteChange.mockResolvedValue(undefined)

    await monitor.check(WORKSPACE)

    expect(messageService.warn).not.toHaveBeenCalled()
  })

  test('prompts for every changed Drive revision when the editor is clean', async () => {
    const { appStateService, driveServer, messageService, monitor, remoteReloadService } =
      createMonitor('Discard & reload', false)

    await monitor.check(WORKSPACE)

    expect(appStateService.isRoCrateDirty).toHaveBeenCalled()
    expect(messageService.warn).toHaveBeenCalledTimes(1)
    expect(remoteReloadService.reload).toHaveBeenCalledTimes(1)
    await monitor.check(WORKSPACE)
    expect(remoteReloadService.reload).toHaveBeenCalledTimes(1)

    driveServer.getRemoteChange.mockResolvedValue({
      name: 'ro-crate-metadata.json',
      modifiedTime: '2026-11-03T10:01:00Z',
      revision: 'version:3',
    })
    await monitor.check(WORKSPACE)
    expect(messageService.warn).toHaveBeenCalledTimes(2)
  })

  test('does not mark a failed reload as adopted', async () => {
    const { monitor, remoteReloadService } = createMonitor('Discard & reload', false)
    remoteReloadService.reload
      .mockRejectedValueOnce(new Error('temporary Drive read failure'))
      .mockResolvedValueOnce(undefined)
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)

    await monitor.check(WORKSPACE)
    await monitor.check(WORKSPACE)

    expect(remoteReloadService.reload).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })

  test('remembers Always merge and skips the prompt in automatic mode', async () => {
    const first = createMonitor('Always merge')
    await first.monitor.check(WORKSPACE)
    expect(first.preferenceService.set).toHaveBeenCalledWith(
      'rockit.googleDrive.remoteMetadataAction',
      'merge',
      expect.anything(),
    )

    const automatic = createMonitor(undefined, true, 'merge')
    await automatic.monitor.check(WORKSPACE)
    expect(automatic.messageService.warn).not.toHaveBeenCalled()
    expect(automatic.remoteReloadService.previewMerge).toHaveBeenCalledTimes(1)
  })
})
