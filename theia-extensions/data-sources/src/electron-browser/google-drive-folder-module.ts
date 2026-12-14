// ******************************************************************************************
// Copyright (C) 2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { FrontendApplicationContribution } from '@theia/core/lib/browser'
import { WebSocketConnectionProvider } from '@theia/core/lib/browser/messaging/ws-connection-provider'
import { CommandContribution, MenuContribution } from '@theia/core/lib/common'
import { ContainerModule } from '@theia/core/shared/inversify'
import {
  DRIVE_DESKTOP_SERVICE_PATH,
  DriveDesktopService,
} from '../common/drive-desktop-protocol'
import { GoogleDriveFolderContribution } from './google-drive-folder-contribution'

export default new ContainerModule((bind) => {
  bind(DriveDesktopService)
    .toDynamicValue((ctx) =>
      ctx.container.get(WebSocketConnectionProvider).createProxy<DriveDesktopService>(
        DRIVE_DESKTOP_SERVICE_PATH,
      ),
    )
    .inSingletonScope()
  bind(GoogleDriveFolderContribution).toSelf().inSingletonScope()
  bind(CommandContribution).toService(GoogleDriveFolderContribution)
  bind(MenuContribution).toService(GoogleDriveFolderContribution)
  bind(FrontendApplicationContribution).toService(GoogleDriveFolderContribution)
})
