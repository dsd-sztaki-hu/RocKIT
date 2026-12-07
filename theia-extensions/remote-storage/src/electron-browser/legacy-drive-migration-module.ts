// ******************************************************************************************
// Copyright (C) 2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { FrontendApplicationContribution } from '@theia/core/lib/browser'
import { CommandContribution, MenuContribution } from '@theia/core/lib/common'
import { ContainerModule } from '@theia/core/shared/inversify'
import { LegacyDriveMigrationContribution } from './legacy-drive-migration-contribution'
import { DesktopDriveMergeContribution } from './desktop-drive-merge-contribution'
import { DesktopMountedMetadataSaveGuard } from '../browser/remote-storage-save-api'

export default new ContainerModule((bind) => {
  bind(LegacyDriveMigrationContribution).toSelf().inSingletonScope()
  bind(FrontendApplicationContribution).toService(LegacyDriveMigrationContribution)
  bind(CommandContribution).toService(LegacyDriveMigrationContribution)
  bind(MenuContribution).toService(LegacyDriveMigrationContribution)
  bind(DesktopDriveMergeContribution).toSelf().inSingletonScope()
  bind(FrontendApplicationContribution).toService(DesktopDriveMergeContribution)
  bind(DesktopMountedMetadataSaveGuard).toService(DesktopDriveMergeContribution)
})
