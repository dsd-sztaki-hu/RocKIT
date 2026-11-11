// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

jest.mock('@theia/core/lib/browser', () => ({
  OpenerService: Symbol('OpenerService'),
  open: jest.fn(),
}))

import { environment } from '@theia/core/lib/common'
import { GoogleDriveAuthService } from '../src/browser/google-drive-auth-service'
import { GOOGLE_DRIVE_OAUTH_CLIENT_IDS } from '../src/browser/google-drive-config'
import { GoogleDriveConnectionStatusService } from '../src/browser/google-drive-connection-status-service'
import { GoogleDriveOAuthServer } from '../src/common/google-drive-oauth-protocol'

const createServer = (): jest.Mocked<GoogleDriveOAuthServer> =>
  ({
    getConnectionStatus: jest.fn(async () => ({ state: 'connected' })),
    startAuthorization: jest.fn(),
    waitForAuthorization: jest.fn(async () => undefined),
    disconnect: jest.fn(async () => undefined),
  }) as unknown as jest.Mocked<GoogleDriveOAuthServer>

const createService = (server: GoogleDriveOAuthServer): {
  auth: GoogleDriveAuthService
  status: GoogleDriveConnectionStatusService
} => {
  const status = new GoogleDriveConnectionStatusService()
  ;(
    status as unknown as { driveServer: GoogleDriveOAuthServer }
  ).driveServer = server
  const auth = new GoogleDriveAuthService()
  ;(auth as unknown as { oauthServer: GoogleDriveOAuthServer }).oauthServer = server
  ;(
    auth as unknown as {
      connectionStatus: GoogleDriveConnectionStatusService
    }
  ).connectionStatus = status
  return { auth, status }
}

describe('GoogleDriveAuthService', () => {
  beforeEach(() => {
    jest.spyOn(environment.electron, 'is').mockReturnValue(true)
  })

  afterEach(() => {
    jest.restoreAllMocks()
    delete (globalThis as unknown as { window?: Window }).window
    delete (globalThis as unknown as { document?: Document }).document
  })

  test('reuses a valid connection when opening another Drive folder', async () => {
    const server = createServer()
    const { auth, status } = createService(server)

    await expect(auth.connect()).resolves.toEqual({})

    expect(server.startAuthorization).not.toHaveBeenCalled()
    expect(status.current).toEqual({ state: 'connected' })
  })

  test('opens browser OAuth in a popup with an origin callback', async () => {
    jest.mocked(environment.electron.is).mockReturnValue(false)
    const popup = {
      close: jest.fn(),
      closed: false,
      focus: jest.fn(),
      location: { href: '' },
    }
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { open: jest.fn(() => popup) },
    })
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { baseURI: 'https://example.test/rockit/' },
    })
    const server = createServer()
    server.getConnectionStatus.mockResolvedValue({ state: 'disconnected' })
    server.startAuthorization.mockResolvedValue({
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=state',
      requestId: 'request-id',
    })
    const { auth, status } = createService(server)

    await expect(auth.connect()).resolves.toEqual({ requestId: 'request-id' })

    expect(server.startAuthorization).toHaveBeenCalledWith(
      GOOGLE_DRIVE_OAUTH_CLIENT_IDS.browser,
      false,
      'https://example.test/rockit/oauth/google-drive',
    )
    expect(popup.location.href).toContain('accounts.google.com')
    expect(popup.focus).toHaveBeenCalled()
    expect(status.current).toEqual({ state: 'connected' })
  })

  test('removes the stored session and marks the connection disconnected', async () => {
    const server = createServer()
    const { auth, status } = createService(server)
    status.markConnected()

    await auth.disconnect()

    expect(server.disconnect).toHaveBeenCalledTimes(1)
    expect(status.current).toEqual({ state: 'disconnected' })
  })
})
