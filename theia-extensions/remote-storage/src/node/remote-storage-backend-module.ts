// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import {
  ConnectionHandler,
  JsonRpcConnectionHandler,
} from '@theia/core/lib/common/messaging'
import { BackendApplicationContribution } from '@theia/core/lib/node'
import { LocalizationContribution } from '@theia/core/lib/node/i18n/localization-contribution'
import { ContainerModule } from 'inversify'
import {
  GOOGLE_DRIVE_OAUTH_PATH,
  GoogleDriveOAuthClient,
  GoogleDriveOAuthServer,
} from '../common/google-drive-oauth-protocol'
import { GoogleDriveOAuthCallbackContribution } from './google-drive-oauth-callback-contribution'
import { GoogleDriveOAuthServerImpl } from './google-drive-oauth-server'
import { RemoteStorageLocalizationContribution } from './remote-storage-localization-contribution'

export default new ContainerModule((bind) => {
  bind(RemoteStorageLocalizationContribution).toSelf().inSingletonScope()
  bind(LocalizationContribution).toService(RemoteStorageLocalizationContribution)

  bind(GoogleDriveOAuthServerImpl).toSelf().inSingletonScope()
  bind(GoogleDriveOAuthServer).toService(GoogleDriveOAuthServerImpl)
  bind(GoogleDriveOAuthCallbackContribution).toSelf().inSingletonScope()
  bind(BackendApplicationContribution).toService(GoogleDriveOAuthCallbackContribution)

  bind(ConnectionHandler)
    .toDynamicValue(
      (context) =>
        new JsonRpcConnectionHandler<GoogleDriveOAuthClient>(
          GOOGLE_DRIVE_OAUTH_PATH,
          (client) => {
            const server =
              context.container.get<GoogleDriveOAuthServer>(GoogleDriveOAuthServer)
            server.setClient(client)
            return server
          },
        ),
    )
    .inSingletonScope()
})
