// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { WebSocketConnectionProvider } from '@theia/core/lib/browser'
import { CommandContribution, MenuContribution } from '@theia/core/lib/common'
import { ContainerModule } from '@theia/core/shared/inversify'
import {
  GOOGLE_DRIVE_OAUTH_PATH,
  GoogleDriveOAuthServer,
} from '../common/google-drive-oauth-protocol'
import { DataSourceService } from './data-source-service'
import { DataSourcesContribution } from './data-sources-contribution'
import { GoogleDriveAuthService } from './google-drive-auth-service'

export default new ContainerModule((bind) => {
  bind(GoogleDriveOAuthServer)
    .toDynamicValue((context) =>
      context.container
        .get(WebSocketConnectionProvider)
        .createProxy<GoogleDriveOAuthServer>(GOOGLE_DRIVE_OAUTH_PATH),
    )
    .inSingletonScope()
  bind(DataSourceService).toSelf().inSingletonScope()
  bind(GoogleDriveAuthService).toSelf().inSingletonScope()
  bind(DataSourcesContribution).toSelf().inSingletonScope()
  bind(CommandContribution).toService(DataSourcesContribution)
  bind(MenuContribution).toService(DataSourcesContribution)
})
