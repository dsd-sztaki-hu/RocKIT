// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { GoogleDriveConnectionStatusService } from '../src/browser/google-drive-connection-status-service'
import { GoogleDriveOAuthServer } from '../src/common/google-drive-oauth-protocol'

const WORKSPACE = 'gdrive://drive/1AbC/Dataset'

const createServer = (): jest.Mocked<GoogleDriveOAuthServer> =>
  ({
    setClient: jest.fn(),
    startAuthorization: jest.fn(),
    waitForAuthorization: jest.fn(),
    cancelAuthorization: jest.fn(),
    disconnect: jest.fn(),
    getConnectionStatus: jest.fn(async () => ({ state: 'connected' })),
    listFolders: jest.fn(),
    getFolderWorkspaceUri: jest.fn(),
    stat: jest.fn(async () => ({
      name: 'Dataset',
      type: 'directory',
      size: 0,
      ctime: 1,
      mtime: 2,
    })),
    readDirectory: jest.fn(),
    scanTree: jest.fn(),
    readFile: jest.fn(),
    getRemoteChange: jest.fn(),
    createDirectory: jest.fn(),
    writeFile: jest.fn(async () => ({ status: 'written' })),
    rename: jest.fn(),
    delete: jest.fn(),
  }) as unknown as jest.Mocked<GoogleDriveOAuthServer>

const createService = (
  server: GoogleDriveOAuthServer,
): GoogleDriveConnectionStatusService => {
  const service = new GoogleDriveConnectionStatusService()
  ;(
    service as unknown as { driveServer: GoogleDriveOAuthServer }
  ).driveServer = server
  return service
}

describe('GoogleDriveConnectionStatusService', () => {
  test('shows reconnecting while validating the mounted folder, then connected', async () => {
    const server = createServer()
    const service = createService(server)
    const states: string[] = []
    service.onDidChange((status) => states.push(status.state))

    await expect(service.check(WORKSPACE)).resolves.toEqual({ state: 'connected' })

    expect(states).toEqual(['reconnecting', 'connected'])
    expect(server.getConnectionStatus).toHaveBeenCalledTimes(1)
    expect(server.stat).toHaveBeenCalledWith(WORKSPACE)
  })

  test('reports expired authorization without trying to read the folder', async () => {
    const server = createServer()
    server.getConnectionStatus.mockResolvedValue({ state: 'expired' })
    const service = createService(server)

    await expect(service.check(WORKSPACE)).resolves.toEqual({ state: 'expired' })

    expect(server.stat).not.toHaveBeenCalled()
    expect(service.current).toEqual({ state: 'expired' })
  })

  test('reports a connection problem when the mounted folder cannot be reached', async () => {
    const server = createServer()
    server.stat.mockRejectedValue(new Error('network unavailable'))
    const service = createService(server)

    await expect(service.check(WORKSPACE)).resolves.toEqual({
      state: 'error',
      message: 'network unavailable',
    })
  })

  test('shows saving during a Drive write and returns to connected', async () => {
    const service = createService(createServer())
    const states: string[] = []
    service.onDidChange((status) => states.push(status.state))
    let finishWrite: (() => void) | undefined
    const write = service.runWrite(
      () =>
        new Promise<void>((resolve) => {
          finishWrite = resolve
        }),
    )

    expect(service.current).toEqual({ state: 'saving' })
    finishWrite?.()
    await write

    expect(states).toEqual(['saving', 'connected'])
  })

  test('keeps a failed Drive write visible as a connection problem', async () => {
    const service = createService(createServer())

    await expect(
      service.runWrite(async () => {
        throw new Error('upload failed')
      }),
    ).rejects.toThrow('upload failed')

    expect(service.current).toEqual({
      state: 'error',
      message: 'upload failed',
    })
  })

  test('clears the visible connection state after disconnecting', () => {
    const service = createService(createServer())
    const states: string[] = []
    service.onDidChange((status) => states.push(status.state))
    service.markConnected()

    service.markDisconnected()

    expect(service.current).toEqual({ state: 'disconnected' })
    expect(states).toEqual(['connected', 'disconnected'])
  })
})
