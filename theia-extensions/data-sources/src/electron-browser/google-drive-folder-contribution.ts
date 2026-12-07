// ******************************************************************************************
// Copyright (C) 2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { FrontendApplicationContribution, OpenerService, open } from '@theia/core/lib/browser'
import { StorageService } from '@theia/core/lib/browser/storage-service'
import {
  Command,
  CommandContribution,
  CommandRegistry,
  CommandService,
  MenuContribution,
  MenuModelRegistry,
  MessageService,
  nls,
  QuickInputService,
  QuickPickItem,
} from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { Disposable } from '@theia/core/lib/common/disposable'
import { inject, injectable } from '@theia/core/shared/inversify'
import { FileService } from '@theia/filesystem/lib/browser/file-service'
import { FileDialogService } from '@theia/filesystem/lib/browser/file-dialog'
import { FileStat } from '@theia/filesystem/lib/common/files'
import { WorkspaceService } from '@theia/workspace/lib/browser'
import { AddDataSourceMenu, AddLocalDataSourceCommand } from '../browser/data-sources-contribution'
import { DataSourceService } from '../browser/data-source-service'
import {
  DriveDesktopInstallStatus,
  DriveDesktopService,
} from '../common/drive-desktop-protocol'

const INSTALL_HELP_URL = 'https://support.google.com/drive/answer/10838124'
const STORAGE_KEY = 'rockit:desktop-drive-folders'
const RECONCILE_INTERVAL_MS = 60_000
// This submenu is registered by remote-storage, which depends on data-sources.
const OPEN_FROM_REMOTE_MENU = ['rockit.remoteStorage.openFromRemote']

type FolderUse = 'workspace' | 'data-source'
export interface ConnectGoogleDriveFolderOptions {
  use?: FolderUse
  /** Return an accessible local folder without opening or recording it. */
  selectOnly?: boolean
}
interface DriveFolderRecord {
  uri: string
  use: FolderUse
}
interface MountedFolderPick extends QuickPickItem {
  folder: FileStat
}

export const ConnectGoogleDriveFolderCommand: Command = {
  id: 'data-sources.connect-google-drive-folder',
  label: nls.localize('rockit/driveDesktop/connect', 'Connect Google Drive folder…'),
}

export const OpenGoogleDriveFolderCommand: Command = {
  id: 'data-sources.open-google-drive-desktop-folder',
  label: nls.localize('rockit/driveDesktop/openMenu', 'Google Drive…'),
}

export const AddGoogleDriveFolderDataSourceCommand: Command = {
  id: 'data-sources.add-google-drive-desktop-folder',
  label: nls.localize('rockit/driveDesktop/addMenu', 'Google Drive…'),
}

/** Used after a legacy Drive folder has been validated and opened locally. */
export const RecordGoogleDriveFolderCommand: Command = {
  id: 'data-sources.record-google-drive-folder',
}

@injectable()
export class GoogleDriveFolderContribution
  implements CommandContribution, MenuContribution, FrontendApplicationContribution {
  @inject(DriveDesktopService) protected readonly driveDesktop: DriveDesktopService
  @inject(FileDialogService) protected readonly fileDialogService: FileDialogService
  @inject(FileService) protected readonly fileService: FileService
  @inject(DataSourceService) protected readonly dataSourceService: DataSourceService
  @inject(WorkspaceService) protected readonly workspaceService: WorkspaceService
  @inject(StorageService) protected readonly storageService: StorageService
  @inject(CommandService) protected readonly commandService: CommandService
  @inject(MessageService) protected readonly messageService: MessageService
  @inject(QuickInputService) protected readonly quickInputService: QuickInputService
  @inject(OpenerService) protected readonly openerService: OpenerService

  protected records: DriveFolderRecord[] = []
  protected watches = new Map<string, Disposable>()
  protected pendingRefresh: ReturnType<typeof setTimeout> | undefined
  protected reconciling = false
  protected reconcileRequested = false
  protected unavailable = new Set<string>()

  registerCommands(commands: CommandRegistry): void {
    commands.registerCommand(ConnectGoogleDriveFolderCommand, {
      execute: (options?: ConnectGoogleDriveFolderOptions) => this.connect(options),
    })
    commands.registerCommand(OpenGoogleDriveFolderCommand, {
      execute: () => this.connect({ use: 'workspace' }),
    })
    commands.registerCommand(AddGoogleDriveFolderDataSourceCommand, {
      execute: () => this.connect({ use: 'data-source' }),
    })
    commands.registerCommand(RecordGoogleDriveFolderCommand, {
      execute: async (uri: URI, use: FolderUse) => {
        await this.rememberFolder(uri, use)
        this.ensureWatch(uri, use)
      },
    })
  }

  registerMenus(menus: MenuModelRegistry): void {
    menus.registerMenuAction(OPEN_FROM_REMOTE_MENU, {
      commandId: OpenGoogleDriveFolderCommand.id,
      order: '10',
    })
    menus.registerMenuAction(AddDataSourceMenu, {
      commandId: AddGoogleDriveFolderDataSourceCommand.id,
      order: '10',
    })
  }

  async onStart(): Promise<void> {
    this.records = await this.storageService.getData<DriveFolderRecord[]>(STORAGE_KEY) ?? []
    this.fileService.onDidFilesChange((event) => {
      if (this.activeRecords().some((record) =>
        record.use === 'data-source' &&
        event.changes.some((change) => new URI(record.uri).isEqualOrParent(change.resource))
      )) {
        this.scheduleDataSourceRefresh()
      }
    })
    window.addEventListener('focus', () => void this.reconcile())
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        void this.reconcile()
      }
    })
    window.setInterval(() => {
      if (!document.hidden) {
        void this.reconcile()
      }
    }, RECONCILE_INTERVAL_MS)
    await this.workspaceService.roots
    await this.dataSourceService.ready
    void this.reconcile()
  }

  protected async connect(options: ConnectGoogleDriveFolderOptions = {}): Promise<URI | undefined> {
    while (true) {
      let status: DriveDesktopInstallStatus = 'unknown'
      try {
        status = await this.driveDesktop.detectInstallation()
      } catch (error) {
        console.warn('Could not detect Google Drive for desktop:', error)
      }
      const mountedFolders = await this.mountedFolders()

      if (status === 'absent' && !mountedFolders.length) {
        await this.openInstallHelp()
        const retry = nls.localize('rockit/driveDesktop/tryAgain', 'Try again')
        const choose = nls.localize('rockit/driveDesktop/chooseFolder', 'Choose folder')
        const choice = await this.messageService.info(
          nls.localize(
            'rockit/driveDesktop/installFirst',
            'Install Google Drive for desktop, sign in, and return here. Its installation guide opened in your browser.',
          ), retry, choose,
        )
        if (choice === retry) {
          continue
        }
        if (choice !== choose) {
          return
        }
      } else if (status === 'unknown' && !mountedFolders.length) {
        const choose = nls.localize('rockit/driveDesktop/chooseFolder', 'Choose folder')
        const getDrive = nls.localize('rockit/driveDesktop/getDrive', 'Get Drive for desktop')
        const choice = await this.messageService.info(
          nls.localize(
            'rockit/driveDesktop/unknown',
            'RocKIT could not confirm whether Google Drive for desktop is installed. You can choose a mounted folder or open Google’s installation guide.',
          ), choose, getDrive,
        )
        if (choice === getDrive) {
          await this.openInstallHelp()
          continue
        }
        if (choice !== choose) {
          return
        }
      } else if (status === 'unsupported' && !mountedFolders.length) {
        await this.messageService.info(
          nls.localize(
            'rockit/driveDesktop/linux',
            'Google Drive for desktop is unavailable on Linux. Mount your Drive folder with your desktop environment or another sync tool, then choose that local folder. You can also use the RocKIT browser app for online Drive access.',
          ),
        )
      }

      let use = options.use
      if (!use) {
        const openWorkspace = nls.localize('rockit/driveDesktop/openWorkspace', 'Open as workspace')
        const addSource = nls.localize('rockit/driveDesktop/addSource', 'Add as data source')
        const choice = await this.messageService.info(
          nls.localize(
            'rockit/driveDesktop/selectUse',
            'Choose how to use the mounted Google Drive folder on this computer. If it is not visible, connect or mount your Drive first.',
          ), openWorkspace, addSource,
        )
        if (choice !== openWorkspace && choice !== addSource) {
          return undefined
        }
        use = choice === openWorkspace ? 'workspace' : 'data-source'
      }
      const startingFolder = mountedFolders.length === 0
        ? undefined
        : mountedFolders.length === 1
          ? mountedFolders[0]
          : (await this.quickInputService.pick<MountedFolderPick>(
            mountedFolders.map((folder) => ({
              label: folder.resource.path.base,
              description: folder.resource.path.toString(),
              folder,
            })),
            { title: nls.localize('rockit/driveDesktop/chooseMount', 'Choose a mounted Google Drive folder') },
          ))?.folder
      if (mountedFolders.length > 1 && !startingFolder) return undefined

      const uri = await this.fileDialogService.showOpenDialog({
        title: use === 'data-source' && !options.selectOnly
          ? nls.localize('rockit/driveDesktop/selectSource', 'Select a Google Drive file or folder')
          : nls.localize('rockit/driveDesktop/select', 'Select a Google Drive folder'),
        canSelectFolders: true,
        canSelectFiles: use === 'data-source' && !options.selectOnly,
        canSelectMany: false,
      }, startingFolder)
      if (!uri) {
        const retry = nls.localize('rockit/driveDesktop/tryAgain', 'Try again')
        const getDrive = status === 'unsupported'
          ? undefined
          : nls.localize('rockit/driveDesktop/getDrive', 'Get Drive for desktop')
        const result = await this.messageService.info(
          status === 'unsupported'
            ? nls.localize(
              'rockit/driveDesktop/notMountedLinux',
              'Mount your Google Drive folder with your desktop environment or another sync tool, then try again.',
            )
            : nls.localize(
              'rockit/driveDesktop/notMounted',
              'If your Drive folder is missing, launch Google Drive for desktop, sign in, and wait for it to appear. Then try again.',
            ),
          ...(getDrive ? [retry, getDrive] : [retry]),
        )
        if (result === getDrive) {
          await this.openInstallHelp()
        }
        if (result === retry || result === getDrive) {
          continue
        }
        return
      }

      try {
        const stat = await this.fileService.resolve(uri)
        if (uri.scheme !== 'file' || (!stat.isDirectory && (use !== 'data-source' || options.selectOnly))) {
          throw new Error('The selected location is not a local folder or data source file.')
        }
        if (!stat.isDirectory && /\.(gdoc|gsheet|gslides|gdraw|gform|gmap|gsite)$/i.test(uri.path.base)) {
          throw new Error('Google Docs, Sheets, and Slides shortcuts cannot be imported as files. Export the document to a regular file first.')
        }
        if (options.selectOnly) {
          return uri
        }
        if (use === 'data-source') {
          await this.commandService.executeCommand(AddLocalDataSourceCommand.id, uri)
        } else {
          await this.rememberFolder(uri, use)
          this.workspaceService.open(uri)
        }
        if (use === 'data-source') {
          await this.rememberFolder(uri, use)
        }
        this.ensureWatch(uri, use)
        this.messageService.info(
          nls.localize(
            'rockit/driveDesktop/savedLocally',
            'RocKIT uses this local file or folder. Google Drive for desktop handles cloud sync; saving in RocKIT does not confirm upload. Google Docs, Sheets, and Slides shortcuts open in a browser and are not editable RO-Crate files.',
          ),
        )
        return uri
      } catch (error) {
        const retry = nls.localize('rockit/driveDesktop/tryAgain', 'Try again')
        const result = await this.messageService.error(
          nls.localize(
            'rockit/driveDesktop/inaccessible',
            'RocKIT cannot open this file or folder. Check that Google Drive for desktop is running, signed in, and the location is available. {0}',
            String(error),
          ), retry,
        )
        if (result !== retry) {
          return
        }
      }
    }
  }

  protected async openInstallHelp(): Promise<void> {
    await open(this.openerService, new URI(INSTALL_HELP_URL), { openExternalApp: true })
  }

  protected async mountedFolders(): Promise<FileStat[]> {
    let paths: string[]
    try {
      paths = await this.driveDesktop.findMountedFolders()
    } catch (error) {
      console.warn('Could not locate mounted Google Drive folders:', error)
      return []
    }
    const folders: FileStat[] = []
    for (const path of paths) {
      try {
        const folder = await this.fileService.resolve(URI.fromFilePath(path))
        if (folder.isDirectory) folders.push(folder)
      } catch {
        // A mount can disappear between discovery and the picker opening.
      }
    }
    return folders
  }

  /** Includes workspaces reopened from a saved location and folders inside a detected mount. */
  async isGoogleDriveWorkspace(root: URI): Promise<boolean> {
    if (root.scheme !== 'file') return false
    const records = await this.storageService.getData<DriveFolderRecord[]>(STORAGE_KEY) ?? []
    if (records.some((record) =>
      record.use === 'workspace' && new URI(record.uri).isEqual(root))) {
      return true
    }
    try {
      const mounts = await this.driveDesktop.findMountedFolders()
      return mounts.some((path) => URI.fromFilePath(path).isEqualOrParent(root))
    } catch {
      return false
    }
  }

  protected async rememberFolder(uri: URI, use: FolderUse): Promise<void> {
    this.records = this.records.filter((record) => record.uri !== uri.toString())
    this.records.push({ uri: uri.toString(), use })
    await this.storageService.setData(STORAGE_KEY, this.records)
  }

  protected activeRecords(): DriveFolderRecord[] {
    const workspaceRoots = this.workspaceService.tryGetRoots() ?? []
    const sourceUris = this.dataSourceService.getAll()
    return this.records.filter((record) => record.use === 'workspace'
      ? workspaceRoots.some((root) => root.resource.toString() === record.uri)
      : sourceUris.some((uri) => uri.toString() === record.uri))
  }

  protected ensureWatch(uri: URI, use: FolderUse): void {
    if (use !== 'data-source' || this.watches.has(uri.toString())) {
      return
    }
    try {
      this.watches.set(uri.toString(), this.fileService.watch(uri))
    } catch (error) {
      console.warn('Could not watch Google Drive data source:', error)
    }
  }

  protected scheduleDataSourceRefresh(): void {
    if (this.pendingRefresh) {
      clearTimeout(this.pendingRefresh)
    }
    this.pendingRefresh = setTimeout(() => {
      this.pendingRefresh = undefined
      this.dataSourceService.refresh()
    }, 500)
  }

  protected async reconcile(): Promise<void> {
    if (this.reconciling) {
      this.reconcileRequested = true
      return
    }
    this.reconciling = true
    try {
      const active = this.activeRecords()
      const activeDataSources = new Set(active.filter((record) =>
        record.use === 'data-source').map((record) => record.uri))
      for (const [uri, watch] of this.watches) {
        watch.dispose()
        this.watches.delete(uri)
      }
      for (const record of active) {
        const uri = new URI(record.uri)
        try {
          const stat = await this.fileService.resolve(uri)
          if (record.use === 'workspace' && !stat.isDirectory) {
            throw new Error('The selected workspace is no longer a folder.')
          }
          if (this.unavailable.delete(record.uri)) {
            this.messageService.info(nls.localize(
              'rockit/driveDesktop/availableAgain',
              'The Google Drive file or folder is available again: {0}', uri.path.toString(),
            ))
            this.dataSourceService.refresh()
          }
          if (activeDataSources.has(record.uri)) {
            this.ensureWatch(uri, record.use)
          }
        } catch {
          if (!this.unavailable.has(record.uri)) {
            this.unavailable.add(record.uri)
            const retry = nls.localize('rockit/driveDesktop/tryAgain', 'Try again')
            const choose = nls.localize('rockit/driveDesktop/chooseFolder', 'Choose folder')
            const result = await this.messageService.warn(
              nls.localize(
                'rockit/driveDesktop/folderUnavailable',
                'Google Drive file or folder is unavailable: {0}. Start Drive for desktop, sign in, or reconnect the drive. RocKIT has kept the location.',
                uri.path.toString(),
              ), retry, choose,
            )
            if (result === retry) {
              this.unavailable.delete(record.uri)
              void this.reconcile()
            } else if (result === choose) {
              void this.connect()
            }
          }
        }
      }
    } finally {
      this.reconciling = false
      if (this.reconcileRequested) {
        this.reconcileRequested = false
        window.setTimeout(() => void this.reconcile(), 0)
      }
    }
  }
}
