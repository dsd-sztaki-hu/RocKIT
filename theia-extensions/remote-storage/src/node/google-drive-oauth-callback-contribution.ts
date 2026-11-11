// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { BackendApplicationContribution } from '@theia/core/lib/node'
import * as express from '@theia/core/shared/express'
import { inject, injectable } from 'inversify'
import { GOOGLE_DRIVE_OAUTH_CALLBACK_PATH } from '../common/google-drive-oauth-protocol'
import { GoogleDriveOAuthServerImpl } from './google-drive-oauth-server'

@injectable()
export class GoogleDriveOAuthCallbackContribution
  implements BackendApplicationContribution
{
  @inject(GoogleDriveOAuthServerImpl)
  protected readonly oauthServer: GoogleDriveOAuthServerImpl

  configure(app: express.Application): void {
    app.get(GOOGLE_DRIVE_OAUTH_CALLBACK_PATH, (request, response) => {
      void this.handleCallback(request, response)
    })
  }

  protected async handleCallback(
    request: express.Request,
    response: express.Response,
  ): Promise<void> {
    const result = await this.oauthServer.completeBrowserAuthorization(
      this.queryParameter(request.query.state),
      this.queryParameter(request.query.code),
      this.queryParameter(request.query.error),
    )
    response
      .status(result.status)
      .set({
        'Cache-Control': 'no-store',
        'Content-Security-Policy':
          "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
        'Content-Type': result.contentType,
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      })
      .send(result.body)
  }

  protected queryParameter(value: unknown): string | undefined {
    return typeof value === 'string' ? value : undefined
  }
}
