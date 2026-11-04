// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { CommonMenus, ConfirmDialog } from '@theia/core/lib/browser'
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
import URI from '@theia/core/lib/common/uri'
import { inject, injectable } from '@theia/core/shared/inversify'
import { FileDialogService } from '@theia/filesystem/lib/browser/file-dialog'
import { WorkspaceService } from '@theia/workspace/lib/browser'
import { AppStateService } from 'app-state/lib/browser/state/app-state-service'
import { LoadMaskService } from 'rockit-loadmask/lib/browser/loadmask-service'
import {
  GOOGLE_DRIVE_FILE_SYSTEM_SCHEME,
  GoogleDriveFolder,
} from '../common/google-drive-oauth-protocol'
import { DataSourceService } from './data-source-service'
import { GoogleDriveAuthService } from './google-drive-auth-service'

export const AddDataSourceCommand: Command = {
  id: 'data-sources.add',
  label: nls.localize('rockit/fileExplorer/addDataSource', 'Add New Data Source'),
}

export const OpenGoogleDriveFolderCommand: Command = {
  id: 'data-sources.open.google-drive-folder',
  label: nls.localize(
    'rockit/dataSources/openGoogleDriveFolder',
    'Open Google Drive Folder as RO-Crate…',
  ),
}

export const AddGoogleDriveDataSourceCommand: Command = {
  id: 'data-sources.add.google-drive-folder',
  label: nls.localize(
    'rockit/dataSources/addGoogleDriveDataSource',
    'Add Google Drive Folder as Data Source…',
  ),
}

export const SwitchGoogleDriveAccountCommand: Command = {
  id: 'data-sources.google-drive.switch-account',
  label: nls.localize(
    'rockit/dataSources/googleDriveSwitchAccount',
    'Switch Google Account…',
  ),
}

export const DisconnectGoogleDriveCommand: Command = {
  id: 'data-sources.google-drive.disconnect',
  label: nls.localize(
    'rockit/dataSources/googleDriveDisconnect',
    'Disconnect',
  ),
}

const GOOGLE_DRIVE_FILE_MENU = [...CommonMenus.FILE, '7_google_drive']

interface GoogleDriveFolderPick extends QuickPickItem {
  action: 'open' | 'folder' | 'back'
  folder?: GoogleDriveFolder
}

interface DataSourceTypePick extends QuickPickItem {
  sourceType: 'local' | 'google-drive'
}

type GoogleDriveFolderPurpose = 'workspace' | 'data-source'

@injectable()
export class DataSourcesContribution implements CommandContribution, MenuContribution {
  @inject(FileDialogService) protected readonly fileDialogService: FileDialogService
  @inject(DataSourceService) protected readonly dataSourceService: DataSourceService
  @inject(MessageService) protected readonly messageService: MessageService
  @inject(QuickInputService) protected readonly quickInputService: QuickInputService
  @inject(WorkspaceService) protected readonly workspaceService: WorkspaceService
  @inject(AppStateService) protected readonly appStateService: AppStateService
  @inject(LoadMaskService) protected readonly loadMaskService: LoadMaskService
  @inject(GoogleDriveAuthService)
  protected readonly googleDriveAuthService: GoogleDriveAuthService

  registerCommands(registry: CommandRegistry): void {
    registry.registerCommand(AddDataSourceCommand, {
      execute: () => this.addDataSource(),
    })

    registry.registerCommand(AddGoogleDriveDataSourceCommand, {
      execute: () => this.addGoogleDriveDataSource(),
    })

    registry.registerCommand(OpenGoogleDriveFolderCommand, {
      execute: () => this.openGoogleDriveFolder(false),
    })

    registry.registerCommand(SwitchGoogleDriveAccountCommand, {
      execute: () => this.switchGoogleDriveAccount(),
    })

    registry.registerCommand(DisconnectGoogleDriveCommand, {
      execute: () => this.disconnectGoogleDrive(),
    })
  }

  registerMenus(menus: MenuModelRegistry): void {
    menus.registerMenuAction(CommonMenus.FILE_OPEN, {
      commandId: OpenGoogleDriveFolderCommand.id,
      label: OpenGoogleDriveFolderCommand.label,
      order: 'a03',
    })
    menus.registerMenuAction(CommonMenus.FILE, {
      commandId: AddDataSourceCommand.id,
      label: AddDataSourceCommand.label,
      order: '7.5',
    })
    menus.registerSubmenu(
      GOOGLE_DRIVE_FILE_MENU,
      nls.localize('rockit/dataSources/googleDriveMenu', 'Google Drive'),
      { sortString: '7.6' },
    )
    menus.registerMenuAction(GOOGLE_DRIVE_FILE_MENU, {
      commandId: AddGoogleDriveDataSourceCommand.id,
      label: AddGoogleDriveDataSourceCommand.label,
      order: '0',
    })
    menus.registerMenuAction(GOOGLE_DRIVE_FILE_MENU, {
      commandId: SwitchGoogleDriveAccountCommand.id,
      label: SwitchGoogleDriveAccountCommand.label,
      order: '1',
    })
    menus.registerMenuAction(GOOGLE_DRIVE_FILE_MENU, {
      commandId: DisconnectGoogleDriveCommand.id,
      label: DisconnectGoogleDriveCommand.label,
      order: '2',
    })
  }

  protected async addDataSource(): Promise<void> {
    const picked = await this.quickInputService.pick<DataSourceTypePick>(
      [
        {
          label: nls.localize(
            'rockit/dataSources/localFolderDataSource',
            '$(folder) Local folder',
          ),
          description: nls.localize(
            'rockit/dataSources/localFolderDataSourceDescription',
            'Browse this computer',
          ),
          sourceType: 'local',
        },
        {
          label: nls.localize(
            'rockit/dataSources/googleDriveFolderDataSource',
            '$(cloud) Google Drive folder',
          ),
          description: nls.localize(
            'rockit/dataSources/googleDriveFolderDataSourceDescription',
            'Browse connected Google Drive',
          ),
          sourceType: 'google-drive',
        },
      ],
      {
        title: nls.localize(
          'rockit/dataSources/chooseDataSourceType',
          'Choose a data source',
        ),
        matchOnDescription: true,
      },
    )

    if (picked?.sourceType === 'local') {
      await this.addLocalDataSource()
    } else if (picked?.sourceType === 'google-drive') {
      await this.addGoogleDriveDataSource()
    }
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

  protected async addGoogleDriveDataSource(): Promise<void> {
    try {
      const authorization = await this.googleDriveAuthService.connect()
      const folder = await this.pickGoogleDriveFolder('data-source')
      if (!folder) {
        await this.googleDriveAuthService.cancelAuthorization(authorization)
        return
      }

      const sourceUri = await this.googleDriveAuthService.getFolderWorkspaceUri(folder)
      await this.dataSourceService.add(sourceUri)
      this.messageService.info(
        nls.localize(
          'rockit/dataSources/googleDriveDataSourceAdded',
          'Added Google Drive data source: {0}',
          folder.name,
        ),
      )
    } catch (error) {
      console.error('Could not add Google Drive data source:', error)
      const detail = error instanceof Error ? ` ${error.message}` : ''
      this.messageService.error(
        nls.localize(
          'rockit/dataSources/googleDriveDataSourceFailed',
          'Could not add Google Drive data source.{0}',
          detail,
        ),
      )
    }
  }

  protected async openGoogleDriveFolder(
    forceAccountSelection: boolean,
  ): Promise<void> {
    try {
      const authorizationPromise = this.googleDriveAuthService.connect(
        forceAccountSelection,
      )
      if (forceAccountSelection) {
        this.messageService.info(
          nls.localize(
            'rockit/dataSources/googleDriveSignInOpened',
            'Google authentication opened in your browser.',
          ),
        )
      }
      const authorization = await authorizationPromise
      const folder = await this.pickGoogleDriveFolder('workspace')
      if (!folder) {
        await this.googleDriveAuthService.cancelAuthorization(authorization)
        if (forceAccountSelection) {
          this.messageService.warn(
            nls.localize(
              'rockit/dataSources/googleDriveAccountSwitchedNoFolder',
              'The Google account was switched, but no Drive folder was opened.',
            ),
          )
        }
        return
      }

      const workspaceUri: URI =
        await this.googleDriveAuthService.getFolderWorkspaceUri(folder)

      if (this.workspaceService.opened && !(await this.confirmDatasetSwitch())) {
        await this.googleDriveAuthService.cancelAuthorization(authorization)
        return
      }

      const openMask = this.loadMaskService.show({
        message: nls.localize(
          'rockit/dataSources/googleDriveOpening',
          'Opening Google Drive folder…',
        ),
        delay: 0,
      })
      try {
        await this.workspaceService.openWorkspace(workspaceUri, {
          preserveWindow: false,
        })
      } finally {
        openMask.dispose()
      }
    } catch (error) {
      console.error('Could not open Google Drive folder:', error)
      const detail = error instanceof Error ? ` ${error.message}` : ''
      this.messageService.error(
        nls.localize(
          'rockit/dataSources/googleDriveOpenFailed',
          'Could not open Google Drive folder.{0}',
          detail,
        ),
      )
    }
  }

  protected async switchGoogleDriveAccount(): Promise<void> {
    if (this.isCurrentGoogleDriveDatasetDirty()) {
      this.messageService.warn(
        nls.localize(
          'rockit/dataSources/googleDriveSwitchAccountUnsaved',
          'Save or discard the current Google Drive dataset changes before switching accounts.',
        ),
      )
      return
    }
    await this.openGoogleDriveFolder(true)
  }

  protected async disconnectGoogleDrive(): Promise<void> {
    const currentWorkspace = this.workspaceService.workspace
    if (currentWorkspace?.resource.scheme === GOOGLE_DRIVE_FILE_SYSTEM_SCHEME) {
      await this.workspaceService.close()
      if (
        this.workspaceService.workspace?.resource.scheme ===
        GOOGLE_DRIVE_FILE_SYSTEM_SCHEME
      ) {
        return
      }
    }
    await this.googleDriveAuthService.disconnect()
    this.messageService.info(
      nls.localize(
        'rockit/dataSources/googleDriveDisconnected',
        'Google Drive was disconnected from RocKIT.',
      ),
    )
  }

  protected isCurrentGoogleDriveDatasetDirty(): boolean {
    if (
      this.workspaceService.workspace?.resource.scheme !==
      GOOGLE_DRIVE_FILE_SYSTEM_SCHEME
    ) {
      return false
    }
    const roCrate = this.appStateService.roCrate
    return (
      (Boolean(roCrate) && this.appStateService.isRoCrateDirty(roCrate)) ||
      this.appStateService.isIgnoreListDirty(this.appStateService.ignoreList)
    )
  }

  protected async pickGoogleDriveFolder(
    purpose: GoogleDriveFolderPurpose,
  ): Promise<GoogleDriveFolder | undefined> {
    const stack: GoogleDriveFolder[] = [{ id: 'root', name: 'My Drive' }]

    while (stack.length > 0) {
      const current = stack[stack.length - 1]
      const loadMask = this.loadMaskService.show({
        message: nls.localize(
          'rockit/dataSources/googleDriveLoadingFolders',
          'Loading Google Drive folders…',
        ),
        delay: 250,
      })
      let children: GoogleDriveFolder[]
      try {
        children = await this.googleDriveAuthService.listFolders(current.id)
      } finally {
        loadMask.dispose()
      }

      const picks: GoogleDriveFolderPick[] = [
        {
          label: nls.localize(
            purpose === 'workspace'
              ? 'rockit/dataSources/googleDriveOpenCurrentFolder'
              : 'rockit/dataSources/googleDriveAddCurrentFolder',
            purpose === 'workspace'
              ? '$(check) Open “{0}” as RO-Crate'
              : '$(add) Add “{0}” as data source',
            current.name,
          ),
          action: 'open',
          folder: current,
          alwaysShow: true,
        },
      ]
      if (stack.length > 1) {
        picks.push({
          label: nls.localize('rockit/dataSources/googleDriveBack', '$(arrow-left) Back'),
          action: 'back',
          alwaysShow: true,
        })
      }
      picks.push(
        ...children.map((folder) => ({
          label: `$(folder) ${folder.name}`,
          description: nls.localize(
            'rockit/dataSources/googleDriveBrowseFolder',
            'Browse folder',
          ),
          action: 'folder' as const,
          folder,
        })),
      )

      const picked = await this.quickInputService.pick(picks, {
        title: nls.localize(
          'rockit/dataSources/googleDriveChooseFolder',
          'Choose a Google Drive folder',
        ),
        placeHolder: stack.map((folder) => folder.name).join(' / '),
        matchOnDescription: true,
      })
      if (!picked) {
        return undefined
      }
      if (picked.action === 'open') {
        return picked.folder
      }
      if (picked.action === 'back') {
        stack.pop()
      } else if (picked.folder) {
        stack.push(picked.folder)
      }
    }

    return undefined
  }

  protected async confirmDatasetSwitch(): Promise<boolean> {
    const roCrate = this.appStateService.roCrate
    const hasUnsavedChanges =
      (Boolean(roCrate) && this.appStateService.isRoCrateDirty(roCrate)) ||
      this.appStateService.isIgnoreListDirty(this.appStateService.ignoreList)
    const message = hasUnsavedChanges
      ? nls.localize(
          'rockit/dataSources/googleDriveSwitchUnsaved',
          'The current RO-Crate has unsaved changes. Opening the selected Google Drive folder will switch datasets, and RocKIT will ask whether to save or discard those changes. Continue?',
        )
      : nls.localize(
          'rockit/dataSources/googleDriveSwitch',
          'Opening the selected Google Drive folder will close the current RO-Crate. Continue?',
        )

    return Boolean(
      await new ConfirmDialog({
        title: nls.localize(
          'rockit/dataSources/googleDriveSwitchTitle',
          'Switch RO-Crate?',
        ),
        msg: message,
        ok: nls.localize('rockit/dataSources/googleDriveSwitchAction', 'Switch'),
        cancel: nls.localize('rockit/common/cancel', 'Cancel'),
      }).open(),
    )
  }
}
