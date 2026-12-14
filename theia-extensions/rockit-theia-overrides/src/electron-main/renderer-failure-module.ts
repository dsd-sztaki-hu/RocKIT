// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import {
  ElectronMainApplicationContribution,
  ElectronMainProcessArgv,
} from '@theia/core/lib/electron-main/electron-main-application'
import { ContainerModule } from '@theia/core/shared/inversify'
import { RpcConnectionHandler } from '@theia/core/lib/common/messaging/proxy-factory'
import { ElectronConnectionHandler } from '@theia/core/lib/electron-main/messaging/electron-connection-handler'
import { rockitUpdaterServicePath } from '../common/rockit-updater-service'
import { RendererFailureContribution } from './renderer-failure-contribution'
import { RockitElectronMainProcessArgv } from './rockit-electron-main-process-argv'
import { RockitUpdaterServiceImpl } from './rockit-updater-service-impl'

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
  bind(RockitElectronMainProcessArgv).toSelf().inSingletonScope()
  rebind(ElectronMainProcessArgv).toService(RockitElectronMainProcessArgv)

  bind(RendererFailureContribution).toSelf().inSingletonScope()
  bind(ElectronMainApplicationContribution).toService(RendererFailureContribution)

  bind(RockitUpdaterServiceImpl).toSelf().inSingletonScope()
  bind(ElectronMainApplicationContribution).toService(RockitUpdaterServiceImpl)
  bind(ElectronConnectionHandler)
    .toDynamicValue((context) =>
      new RpcConnectionHandler(
        rockitUpdaterServicePath,
        () => context.container.get(RockitUpdaterServiceImpl),
      ),
    )
    .inSingletonScope()
})
