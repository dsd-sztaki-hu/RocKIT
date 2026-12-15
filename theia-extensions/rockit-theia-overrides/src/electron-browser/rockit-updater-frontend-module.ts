// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { ElectronIpcConnectionProvider } from '@theia/core/lib/electron-browser/messaging/electron-ipc-connection-source'
import { ContainerModule } from '@theia/core/shared/inversify'
import {
  RockitUpdaterService,
  rockitUpdaterServicePath,
} from '../common/rockit-updater-service'

export default new ContainerModule((bind) => {
  bind(RockitUpdaterService)
    .toDynamicValue((context) =>
      ElectronIpcConnectionProvider.createProxy<RockitUpdaterService>(
        context.container,
        rockitUpdaterServicePath,
      ),
    )
    .inSingletonScope()
})
