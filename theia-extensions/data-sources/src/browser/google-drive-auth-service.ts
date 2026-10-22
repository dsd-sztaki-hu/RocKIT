// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { OpenerService, open } from '@theia/core/lib/browser'
import { environment } from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { inject, injectable } from '@theia/core/shared/inversify'
import {
  GoogleDriveImportResult,
  GoogleDriveOAuthServer,
} from '../common/google-drive-oauth-protocol'
import { GOOGLE_DRIVE_OAUTH_CLIENT_IDS } from './google-drive-config'

export interface GoogleDriveSelection {
  requestId: string
  itemCount: number
}

@injectable()
export class GoogleDriveAuthService {
  @inject(OpenerService)
  protected readonly openerService: OpenerService

  @inject(GoogleDriveOAuthServer)
  protected readonly oauthServer: GoogleDriveOAuthServer

  async select(): Promise<GoogleDriveSelection> {
    if (!environment.electron.is()) {
      throw new Error('Google Drive import is not available in the browser build yet.')
    }

    const { authorizationUrl, requestId } = await this.oauthServer.startAuthorization(
      GOOGLE_DRIVE_OAUTH_CLIENT_IDS.electron,
    )
    await this.openAuthorizationUrl(authorizationUrl)
    const itemCount = await this.oauthServer.waitForSelection(requestId)
    return { requestId, itemCount }
  }

  async importSelection(
    selection: GoogleDriveSelection,
    destinationUri: URI,
  ): Promise<GoogleDriveImportResult> {
    return this.oauthServer.importSelection(
      selection.requestId,
      destinationUri.toString(),
    )
  }

  async cancelSelection(selection: GoogleDriveSelection): Promise<void> {
    await this.oauthServer.cancelSelection(selection.requestId)
  }

  protected async openAuthorizationUrl(authorizationUrl: string): Promise<void> {
    await open(this.openerService, new URI(authorizationUrl), {
      openExternalApp: true,
    })
  }
}
