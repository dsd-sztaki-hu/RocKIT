// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { LocalizationContribution } from '@theia/core/lib/node/i18n/localization-contribution'
import { ContainerModule } from 'inversify'
import { RemoteStorageLocalizationContribution } from './remote-storage-localization-contribution'

export default new ContainerModule((bind) => {
  bind(RemoteStorageLocalizationContribution).toSelf().inSingletonScope()
  bind(LocalizationContribution).toService(RemoteStorageLocalizationContribution)
})
