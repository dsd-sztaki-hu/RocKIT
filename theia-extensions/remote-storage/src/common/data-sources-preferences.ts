// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import {
  createPreferenceProxy,
  PreferenceContribution,
  PreferenceProxy,
  PreferenceSchema,
  PreferenceService,
} from '@theia/core'
import { interfaces } from '@theia/core/shared/inversify'

export const RemoteStorageRemoteMetadataAction =
  'rockit.remoteStorage.remoteMetadataAction'
export type RemoteStorageRemoteMetadataActionValue = 'prompt' | 'merge'

export const DataSourcesPreferenceSchema: PreferenceSchema = {
  properties: {
    [RemoteStorageRemoteMetadataAction]: {
      type: 'string',
      enum: ['prompt', 'merge'],
      default: 'prompt',
      description:
        'Controls whether remote metadata changes are confirmed each time or merged automatically.',
    },
  },
}

export interface DataSourcesConfiguration {
  [RemoteStorageRemoteMetadataAction]: RemoteStorageRemoteMetadataActionValue
}

export const DataSourcesPreferenceContribution = Symbol(
  'DataSourcesPreferenceContribution',
)
export const DataSourcesPreferences = Symbol('DataSourcesPreferences')
export type DataSourcesPreferences = PreferenceProxy<DataSourcesConfiguration>

export function createDataSourcesPreferences(
  preferences: PreferenceService,
  schema: PreferenceSchema = DataSourcesPreferenceSchema,
): DataSourcesPreferences {
  return createPreferenceProxy(preferences, schema)
}

export function bindDataSourcesPreferences(bind: interfaces.Bind): void {
  bind(DataSourcesPreferences)
    .toDynamicValue((context) => {
      const preferences = context.container.get<PreferenceService>(PreferenceService)
      const contribution = context.container.get<PreferenceContribution>(
        DataSourcesPreferenceContribution,
      )
      return createDataSourcesPreferences(preferences, contribution.schema)
    })
    .inSingletonScope()
  bind(DataSourcesPreferenceContribution).toConstantValue({
    schema: DataSourcesPreferenceSchema,
  })
  bind(PreferenceContribution).toService(DataSourcesPreferenceContribution)
}
