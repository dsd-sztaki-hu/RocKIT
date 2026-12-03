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
import URI from '@theia/core/lib/common/uri'
import { DataSourceService } from './data-source-service'
import {
  DataSourceTypeRegistration,
  DataSourceTypeRegistry,
} from './data-source-type-registry'

export const AddDataSourceCommand: Command = {
  id: 'data-sources.add',
  label: nls.localize('rockit/fileExplorer/addDataSource', 'Add New Data Source'),
}

export const AddLocalDataSourceCommand: Command = {
  id: 'data-sources.add.local-folder',
  label: nls.localize('rockit/dataSources/addLocalFolderDataSource', 'Local Folder…'),
}

export const AddDataSourceMenu = ['rockit.dataSources.add']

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
    registry.registerCommand(AddLocalDataSourceCommand, {
      execute: (uri?: URI) => this.addLocalDataSource(uri),
    })
  }

  registerMenus(menus: MenuModelRegistry): void {
    menus.registerSubmenu(
      AddDataSourceMenu,
      nls.localize('rockit/dataSources/addDataSourceMenu', 'Add Data Source'),
    )
    menus.linkCompoundMenuNode({
      newParentPath: CommonMenus.FILE,
      submenuPath: AddDataSourceMenu,
      order: 'a10',
    })
    menus.registerMenuAction(AddDataSourceMenu, {
      commandId: AddLocalDataSourceCommand.id,
      order: '0',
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

  protected async addLocalDataSource(selectedUri?: URI): Promise<void> {
    const uri = selectedUri ?? await this.fileDialogService.showOpenDialog({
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
