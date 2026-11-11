/** @jest-environment jsdom */

// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'
import { DataSourceTypeRegistry } from '../src/browser/data-source-type-registry'
import { DataSourcesContribution } from '../src/browser/data-sources-contribution'

describe('DataSourcesContribution generic source picker', () => {
  test('registers the local-folder source type', () => {
    const registry = new DataSourceTypeRegistry()
    const contribution = new DataSourcesContribution() as unknown as {
      dataSourceTypeRegistry: DataSourceTypeRegistry
      registerLocalSourceType(): void
    }
    contribution.dataSourceTypeRegistry = registry

    contribution.registerLocalSourceType()

    expect(registry.getAll().map(({ id }) => id)).toEqual(['local'])
  })

  test('delegates to the source type selected from the registry', async () => {
    const addLocal = jest.fn(async () => undefined)
    const addRemote = jest.fn(async () => undefined)
    const registry = new DataSourceTypeRegistry()
    registry.register({
      id: 'local',
      label: '$(folder) Local folder',
      order: 0,
      add: addLocal,
    })
    registry.register({
      id: 'remote-storage',
      label: '$(cloud) Remote storage folder',
      order: 100,
      add: addRemote,
    })
    const quickInputService = {
      pick: jest.fn(async (picks: Array<{ sourceType: { id: string } }>) =>
        picks.find(({ sourceType }) => sourceType.id === 'remote-storage'),
      ),
    }
    const contribution = new DataSourcesContribution() as unknown as {
      dataSourceTypeRegistry: DataSourceTypeRegistry
      quickInputService: typeof quickInputService
      addDataSource(): Promise<void>
    }
    contribution.dataSourceTypeRegistry = registry
    contribution.quickInputService = quickInputService

    await contribution.addDataSource()

    expect(quickInputService.pick).toHaveBeenCalledTimes(1)
    expect(addRemote).toHaveBeenCalledTimes(1)
    expect(addLocal).not.toHaveBeenCalled()
  })

  test('adds the local folder selected by the file dialog', async () => {
    const source = new URI('file:///Users/example/Dataset')
    const fileDialogService = {
      showOpenDialog: jest.fn(async () => source),
    }
    const dataSourceService = { add: jest.fn(async () => undefined) }
    const messageService = { info: jest.fn() }
    const contribution = new DataSourcesContribution() as unknown as {
      fileDialogService: typeof fileDialogService
      dataSourceService: typeof dataSourceService
      messageService: typeof messageService
      addLocalDataSource(): Promise<void>
    }
    contribution.fileDialogService = fileDialogService
    contribution.dataSourceService = dataSourceService
    contribution.messageService = messageService

    await contribution.addLocalDataSource()

    expect(fileDialogService.showOpenDialog).toHaveBeenCalledWith({
      title: 'Select a folder to add as a data source',
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
    })
    expect(dataSourceService.add).toHaveBeenCalledWith(source)
    expect(messageService.info).toHaveBeenCalledWith(
      'Added data source: /Users/example/Dataset',
    )
  })
})
