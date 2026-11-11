// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { CommonMenus } from '@theia/core/lib/browser'
import {
  Command,
  CommandContribution,
  CommandRegistry,
  MenuContribution,
  MenuModelRegistry,
  MessageService,
  nls,
  QuickInputService,
  QuickPickItem,
} from '@theia/core/lib/common'
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify'
import { FileDialogService } from '@theia/filesystem/lib/browser/file-dialog'
import { DataSourceService } from './data-source-service'
import {
  DataSourceTypeRegistration,
  DataSourceTypeRegistry,
} from './data-source-type-registry'

export const AddDataSourceCommand: Command = {
  id: 'data-sources.add',
  label: nls.localize('rockit/fileExplorer/addDataSource', 'Add New Data Source'),
}

interface DataSourceTypePick extends QuickPickItem {
  sourceType: DataSourceTypeRegistration
}

@injectable()
export class DataSourcesContribution implements CommandContribution, MenuContribution {
  @inject(FileDialogService) protected readonly fileDialogService: FileDialogService
  @inject(DataSourceService) protected readonly dataSourceService: DataSourceService
  @inject(DataSourceTypeRegistry)
  protected readonly dataSourceTypeRegistry: DataSourceTypeRegistry
  @inject(MessageService) protected readonly messageService: MessageService
  @inject(QuickInputService) protected readonly quickInputService: QuickInputService

  @postConstruct()
  protected registerLocalSourceType(): void {
    this.dataSourceTypeRegistry.register({
      id: 'local',
      label: nls.localize(
        'rockit/dataSources/localFolderDataSource',
        '$(folder) Local folder',
      ),
      description: nls.localize(
        'rockit/dataSources/localFolderDataSourceDescription',
        'Browse this computer',
      ),
      order: 0,
      add: () => this.addLocalDataSource(),
    })
  }

  registerCommands(registry: CommandRegistry): void {
    registry.registerCommand(AddDataSourceCommand, {
      execute: () => this.addDataSource(),
    })
  }

  registerMenus(menus: MenuModelRegistry): void {
    menus.registerMenuAction(CommonMenus.FILE, {
      commandId: AddDataSourceCommand.id,
      label: AddDataSourceCommand.label,
      order: '7.5',
    })
  }

  protected async addDataSource(): Promise<void> {
    const sourceTypes = this.dataSourceTypeRegistry.getAll()
    const picked = await this.quickInputService.pick<DataSourceTypePick>(
      sourceTypes.map((sourceType) => ({
        label: sourceType.label,
        description: sourceType.description,
        sourceType,
      })),
      {
        title: nls.localize(
          'rockit/dataSources/chooseDataSourceType',
          'Choose a data source',
        ),
        matchOnDescription: true,
      },
    )
    await picked?.sourceType.add()
  }

  protected async addLocalDataSource(): Promise<void> {
    const uri = await this.fileDialogService.showOpenDialog({
      title: nls.localize(
        'rockit/fileExplorer/selectDataSource',
        'Select a folder to add as a data source',
      ),
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
    })

    if (!uri) {
      return
    }

    await this.dataSourceService.add(uri)
    this.messageService.info(
      nls.localize(
        'rockit/fileExplorer/dataSourceAdded',
        'Added data source: {0}',
        uri.path.toString(),
      ),
    )
  }
}
