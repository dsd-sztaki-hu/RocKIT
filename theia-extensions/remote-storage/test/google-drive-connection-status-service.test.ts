// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { GoogleDriveConnectionStatusService } from '../src/browser/google-drive-connection-status-service'
import {
  GOOGLE_DRIVE_AUTHORIZATION_REQUIRED_MARKER,
  GoogleDriveOAuthServer,
} from '../src/common/google-drive-oauth-protocol'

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
    refreshTree: jest.fn(),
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
  test('can show reconnecting during an explicit connection check', async () => {
    const server = createServer()
    const service = createService(server)
    const states: string[] = []
    service.onDidChange((status) => states.push(status.state))

    await expect(service.check(WORKSPACE, true)).resolves.toEqual({
      state: 'connected',
    })

    expect(states).toEqual(['reconnecting', 'connected'])
    expect(server.getConnectionStatus).toHaveBeenCalledTimes(1)
    expect(server.stat).toHaveBeenCalledWith(WORKSPACE)
  })

  test('does not flash reconnecting during a routine background check', async () => {
    const server = createServer()
    const service = createService(server)
    service.markConnected()
    const states: string[] = []
    service.onDidChange((status) => states.push(status.state))

    await expect(service.check(WORKSPACE)).resolves.toEqual({ state: 'connected' })

    expect(states).toEqual([])
  })

  test('keeps a working connection green after one transient folder probe failure', async () => {
    const server = createServer()
    const service = createService(server)
    service.markConnected()
    server.stat.mockRejectedValue(new Error('temporary network failure'))

    await expect(service.check(WORKSPACE)).resolves.toEqual({ state: 'connected' })
    await expect(service.check(WORKSPACE)).resolves.toEqual({
      state: 'error',
      message: 'temporary network failure',
    })
  })

  test('keeps a working connection green after one transient token refresh failure', async () => {
    const server = createServer()
    const service = createService(server)
    service.markConnected()
    server.getConnectionStatus.mockResolvedValue({
      state: 'error',
      message: 'temporary token endpoint failure',
    })

    await expect(service.check(WORKSPACE)).resolves.toEqual({ state: 'connected' })
    await expect(service.check(WORKSPACE)).resolves.toEqual({
      state: 'error',
      message: 'temporary token endpoint failure',
    })
  })

  test('a successful Drive read clears a stale probe error', async () => {
    const server = createServer()
    const service = createService(server)
    server.stat.mockRejectedValue(new Error('temporary network failure'))
    await service.check(WORKSPACE)

    await expect(service.runRead(async () => 'loaded')).resolves.toBe('loaded')

    expect(service.current).toEqual({ state: 'connected' })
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

  test('shows sign-in required when Drive rejects the app write grant', async () => {
    const service = createService(createServer())

    await expect(
      service.runWrite(async () => {
        throw new Error('Google Drive write failed: appNotAuthorizedToFile')
      }),
    ).rejects.toThrow('appNotAuthorizedToFile')

    expect(service.current).toEqual({
      state: 'expired',
      message: 'Google Drive write failed: appNotAuthorizedToFile',
    })
  })

  test('shows sign-in required for a stored session with outdated scopes', async () => {
    const service = createService(createServer())

    await expect(
      service.runWrite(async () => {
        throw new Error(
          `${GOOGLE_DRIVE_AUTHORIZATION_REQUIRED_MARKER}: Approve write access.`,
        )
      }),
    ).rejects.toThrow(GOOGLE_DRIVE_AUTHORIZATION_REQUIRED_MARKER)

    expect(service.current).toEqual({
      state: 'expired',
      message: 'Approve write access.',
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
