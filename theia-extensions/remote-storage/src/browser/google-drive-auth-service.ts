// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { OpenerService, open } from '@theia/core/lib/browser'
import { environment, nls } from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { inject, injectable } from '@theia/core/shared/inversify'
import {
  GOOGLE_DRIVE_OAUTH_CALLBACK_PATH,
  GoogleDriveFolder,
  GoogleDriveOAuthServer,
} from '../common/google-drive-oauth-protocol'
import { GOOGLE_DRIVE_OAUTH_CLIENT_IDS } from './google-drive-config'
import { GoogleDriveConnectionStatusService } from './google-drive-connection-status-service'

export interface GoogleDriveAuthorizationSession {
  requestId?: string
}

@injectable()
export class GoogleDriveAuthService {
  @inject(OpenerService)
  protected readonly openerService: OpenerService

  @inject(GoogleDriveOAuthServer)
  protected readonly oauthServer: GoogleDriveOAuthServer

  @inject(GoogleDriveConnectionStatusService)
  protected readonly connectionStatus: GoogleDriveConnectionStatusService

  async connect(
    forceAccountSelection = false,
  ): Promise<GoogleDriveAuthorizationSession> {
    const isElectron = environment.electron.is()
    const popup = isElectron ? undefined : this.openBrowserPopup()

    try {
      if (!forceAccountSelection) {
        const status = await this.oauthServer.getConnectionStatus()
        if (status.state === 'connected') {
          popup?.close()
          this.connectionStatus.markConnected()
          return {}
        }
      }

      this.connectionStatus.markReconnecting()
      const { authorizationUrl, requestId } =
        await this.oauthServer.startAuthorization(
          isElectron
            ? GOOGLE_DRIVE_OAUTH_CLIENT_IDS.electron
            : GOOGLE_DRIVE_OAUTH_CLIENT_IDS.browser,
          forceAccountSelection,
          isElectron ? undefined : this.browserRedirectUri(),
        )
      await this.openAuthorizationUrl(authorizationUrl, popup)
      await this.oauthServer.waitForAuthorization(requestId)
      this.connectionStatus.markConnected()
      return { requestId }
    } catch (error) {
      popup?.close()
      this.connectionStatus.markError(error)
      throw error
    }
  }

  async listFolders(parentId: string): Promise<GoogleDriveFolder[]> {
    return this.oauthServer.listFolders(parentId)
  }

  async getFolderWorkspaceUri(folder: GoogleDriveFolder): Promise<URI> {
    return new URI(await this.oauthServer.getFolderWorkspaceUri(folder))
  }

  async cancelAuthorization(
    authorization: GoogleDriveAuthorizationSession,
  ): Promise<void> {
    if (authorization.requestId) {
      await this.oauthServer.cancelAuthorization(authorization.requestId)
    }
  }

  async disconnect(): Promise<void> {
    await this.oauthServer.disconnect()
    this.connectionStatus.markDisconnected()
  }

  protected async openAuthorizationUrl(
    authorizationUrl: string,
    popup?: Window,
  ): Promise<void> {
    if (popup) {
      if (popup.closed) {
        throw new Error(
          nls.localize(
            'rockit/remoteStorage/googleDrivePopupClosed',
            'The Google sign-in window was closed.',
          ),
        )
      }
      popup.location.href = authorizationUrl
      popup.focus()
      return
    }
    await open(this.openerService, new URI(authorizationUrl), {
      openExternalApp: true,
    })
  }

  protected openBrowserPopup(): Window {
    const popup = window.open(
      'about:blank',
      'rockit-google-drive-oauth',
      'popup=yes,width=520,height=700',
    )
    if (!popup) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/googleDrivePopupBlocked',
          'Allow pop-up windows for RocKIT to connect Google Drive.',
        ),
      )
    }
    return popup
  }

  protected browserRedirectUri(): string {
    return new URL(
      GOOGLE_DRIVE_OAUTH_CALLBACK_PATH.replace(/^\//, ''),
      document.baseURI,
    ).toString()
  }
}
