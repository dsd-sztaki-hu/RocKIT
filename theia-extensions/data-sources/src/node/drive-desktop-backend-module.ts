// ******************************************************************************************
// Copyright (C) 2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { ConnectionHandler, JsonRpcConnectionHandler } from '@theia/core/lib/common/messaging'
import { ContainerModule } from '@theia/core/shared/inversify'
import {
  DRIVE_DESKTOP_SERVICE_PATH,
  DriveDesktopService,
} from '../common/drive-desktop-protocol'
import { NodeDriveDesktopService } from './drive-desktop-service'

export default new ContainerModule((bind) => {
  bind(NodeDriveDesktopService).toSelf().inSingletonScope()
  bind(ConnectionHandler)
    .toDynamicValue((ctx) =>
      new JsonRpcConnectionHandler<DriveDesktopService>(
        DRIVE_DESKTOP_SERVICE_PATH,
        () => ctx.container.get(NodeDriveDesktopService),
      ),
    )
    .inSingletonScope()
})
