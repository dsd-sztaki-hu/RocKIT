// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { CommandContribution, MenuContribution } from '@theia/core/lib/common'
import { ContainerModule } from '@theia/core/shared/inversify'
import { DataSourceService } from './data-source-service'
import { DataSourceTypeRegistry } from './data-source-type-registry'
import { DataSourcesContribution } from './data-sources-contribution'

export default new ContainerModule((bind) => {
  bind(DataSourceService).toSelf().inSingletonScope()
  bind(DataSourceTypeRegistry).toSelf().inSingletonScope()
  bind(DataSourcesContribution).toSelf().inSingletonScope()
  bind(CommandContribution).toService(DataSourcesContribution)
  bind(MenuContribution).toService(DataSourcesContribution)
})
