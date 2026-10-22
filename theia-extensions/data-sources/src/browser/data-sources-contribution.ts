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
  MenuPath,
  MessageService,
  nls,
} from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { inject, injectable } from '@theia/core/shared/inversify'
import { FileDialogService } from '@theia/filesystem/lib/browser/file-dialog'
import { DataSourceService } from './data-source-service'
import { GoogleDriveAuthService } from './google-drive-auth-service'

export const AddDataSourceCommand: Command = {
  id: 'data-sources.add',
  label: nls.localize('rockit/fileExplorer/addDataSource', 'Add New Data Source'),
}

export const ImportFromGoogleDriveCommand: Command = {
  id: 'data-sources.import.google-drive',
  label: nls.localize('rockit/dataSources/googleDrive', 'Google Drive…'),
}

export const IMPORT_FROM_MENU: MenuPath = [...CommonMenus.FILE, '7_import_from']

@injectable()
export class DataSourcesContribution implements CommandContribution, MenuContribution {
  @inject(FileDialogService) protected readonly fileDialogService: FileDialogService
  @inject(DataSourceService) protected readonly dataSourceService: DataSourceService
  @inject(MessageService) protected readonly messageService: MessageService
  @inject(GoogleDriveAuthService)
  protected readonly googleDriveAuthService: GoogleDriveAuthService

  registerCommands(registry: CommandRegistry): void {
    registry.registerCommand(AddDataSourceCommand, {
      execute: async () => {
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
      },
    })

    registry.registerCommand(ImportFromGoogleDriveCommand, {
      execute: async () => {
        try {
          const selectionPromise = this.googleDriveAuthService.select()
          this.messageService.info(
            nls.localize(
              'rockit/dataSources/googleDriveSignInOpened',
              'Google Drive opened in your browser. Select files or folders to import.',
            ),
          )
          const selection = await selectionPromise
          const destination = await this.fileDialogService.showOpenDialog({
            title: nls.localize(
              'rockit/dataSources/selectGoogleDriveImportFolder',
              'Choose Where to Save Google Drive Items',
            ),
            openLabel: nls.localize('rockit/dataSources/importHere', 'Save Here'),
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
          })
          if (!destination) {
            await this.googleDriveAuthService.cancelSelection(selection)
            return
          }

          this.messageService.info(
            nls.localize(
              'rockit/dataSources/googleDriveImportStarted',
              'Importing {0} selected Google Drive item(s)…',
              selection.itemCount,
            ),
          )
          const result = await this.googleDriveAuthService.importSelection(
            selection,
            destination,
          )
          for (const datasetUri of result.datasetUris) {
            await this.dataSourceService.add(new URI(datasetUri))
          }

          const warningSuffix = result.warnings.length
            ? nls.localize(
                'rockit/dataSources/googleDriveImportWarnings',
                ' {0} item(s) were skipped.',
                result.warnings.length,
              )
            : ''
          this.messageService.info(
            nls.localize(
              'rockit/dataSources/googleDriveImportComplete',
              'Imported {0} file(s) and added {1} dataset(s).{2}',
              result.importedFileCount,
              result.datasetUris.length,
              warningSuffix,
            ),
          )
          for (const warning of result.warnings) {
            console.warn(`Google Drive import: ${warning}`)
          }
        } catch (error) {
          console.error('Google Drive import failed:', error)
          const detail = error instanceof Error ? ` ${error.message}` : ''
          this.messageService.error(
            nls.localize(
              'rockit/dataSources/googleDriveImportFailed',
              'Google Drive import failed.{0}',
              detail,
            ),
          )
        }
      },
    })
  }

  registerMenus(menus: MenuModelRegistry): void {
    menus.registerSubmenu(
      IMPORT_FROM_MENU,
      nls.localize('rockit/dataSources/importFrom', 'Import From'),
      { sortString: '7.4' },
    )
    menus.registerMenuAction(IMPORT_FROM_MENU, {
      commandId: ImportFromGoogleDriveCommand.id,
      label: ImportFromGoogleDriveCommand.label,
      order: 'a10',
    })
    menus.registerMenuAction(CommonMenus.FILE, {
      commandId: AddDataSourceCommand.id,
      label: AddDataSourceCommand.label,
      order: '7.5',
    })
  }
}
