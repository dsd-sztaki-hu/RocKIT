// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { MessageService } from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { GoogleDriveRemoteChangeMonitor } from '../src/browser/google-drive-remote-change-monitor'
import { GoogleDriveRemoteReloadService } from '../src/browser/google-drive-remote-reload-service'
import { GoogleDriveOAuthServer } from '../src/common/google-drive-oauth-protocol'

const WORKSPACE = new URI('gdrive://drive/1AbC/Dataset')

const createMonitor = (choice: string | undefined = 'Later') => {
  const driveServer = {
    getRemoteChange: jest.fn(async () => ({
      name: 'ro-crate-metadata.json',
      modifiedTime: '2026-11-03T10:00:00Z',
      revision: 'version:2',
    })),
  } as unknown as jest.Mocked<GoogleDriveOAuthServer>
  const remoteReloadService = {
    reload: jest.fn(async () => undefined),
  } as jest.Mocked<GoogleDriveRemoteReloadService>
  const messageService = {
    warn: jest.fn(async () => choice),
    info: jest.fn(async () => undefined),
    error: jest.fn(async () => undefined),
  } as unknown as jest.Mocked<MessageService>
  const monitor = new GoogleDriveRemoteChangeMonitor()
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
  return { driveServer, messageService, monitor, remoteReloadService }
}

describe('GoogleDriveRemoteChangeMonitor', () => {
  test('warns once for the same remote revision when reload is deferred', async () => {
    const { driveServer, messageService, monitor, remoteReloadService } =
      createMonitor('Later')

    await monitor.check(WORKSPACE)
    await monitor.check(WORKSPACE)

    expect(driveServer.getRemoteChange).toHaveBeenCalledTimes(2)
    expect(messageService.warn).toHaveBeenCalledTimes(1)
    expect(remoteReloadService.reload).not.toHaveBeenCalled()
  })

  test('reloads application state when the user accepts the remote revision', async () => {
    const { messageService, monitor, remoteReloadService } = createMonitor(
      'Reload now',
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
})
