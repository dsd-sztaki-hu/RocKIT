// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import {
  ConnectionHandler,
  JsonRpcConnectionHandler,
} from '@theia/core/lib/common/messaging'
import { ContainerModule } from 'inversify'
import {
  GOOGLE_DRIVE_OAUTH_PATH,
  GoogleDriveOAuthServer,
} from '../common/google-drive-oauth-protocol'
import { GoogleDriveImporter } from './google-drive-importer'
import { GoogleDriveOAuthServerImpl } from './google-drive-oauth-server'

export default new ContainerModule((bind) => {
  bind(GoogleDriveImporter).toSelf().inSingletonScope()
  bind(GoogleDriveOAuthServer).to(GoogleDriveOAuthServerImpl).inSingletonScope()

  bind(ConnectionHandler)
    .toDynamicValue(
      (context) =>
        new JsonRpcConnectionHandler(GOOGLE_DRIVE_OAUTH_PATH, () =>
          context.container.get(GoogleDriveOAuthServer),
        ),
    )
    .inSingletonScope()
})
