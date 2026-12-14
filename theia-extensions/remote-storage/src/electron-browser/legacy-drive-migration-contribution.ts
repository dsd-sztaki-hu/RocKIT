// ******************************************************************************************
// Copyright (C) 2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { CommonMenus, FrontendApplicationContribution } from '@theia/core/lib/browser'
import { CredentialsService } from '@theia/core/lib/browser/credentials-service'
import {
  Command,
  CommandContribution,
  CommandRegistry,
  CommandService,
  MenuContribution,
  MenuModelRegistry,
  MessageService,
  nls,
} from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { inject, injectable } from '@theia/core/shared/inversify'
import { FileService } from '@theia/filesystem/lib/browser/file-service'
import { PluginServer } from '@theia/plugin-ext/lib/common/plugin-protocol'
import { WorkspaceService } from '@theia/workspace/lib/browser'
import { WorkspaceServer } from '@theia/workspace/lib/common'
import { AppStateService } from 'app-state/lib/browser/state/app-state-service'
import { DataSourceService } from 'data-sources/lib/browser/data-source-service'
import {
  ConnectGoogleDriveFolderCommand,
  RecordGoogleDriveFolderCommand,
} from 'data-sources/lib/electron-browser/google-drive-folder-contribution'
import { readUtf8TextFile } from 'rockit-common/lib/browser'

const LEGACY_EXTENSION_ID = 'sztaki-dsd.google-drive-storage-provider'
const LEGACY_TOKEN_KEY = 'rockit.googleDrive.oauthTokens'
const LEGACY_METADATA_KEY = 'rockit.googleDrive.connectionMetadata'
const LEGACY_CHANGE_KEY = 'rockit.googleDrive.changeMonitor'
const PENDING_WORKSPACE_KEY = 'rockit:legacy-drive-workspace-migration'
const PENDING_CLEANUP_KEY = 'rockit:legacy-drive-credential-cleanup'
const MIGRATIONS_KEY = 'rockit:legacy-drive-migrations'

interface MigrationRecord {
  from: string
  to: string
  use: 'workspace' | 'data-source'
  completedAt: number
}

interface PendingWorkspaceMigration {
  from: string
  to: string
}

export const MigrateLegacyDriveCommand: Command = {
  id: 'rockit.googleDrive.migrateLegacyDesktop',
  label: nls.localize('rockit/driveMigration/command', 'Migrate old Google Drive folder…'),
}

export const RemoveLegacyDriveAuthorizationCommand: Command = {
  id: 'rockit.googleDrive.removeLegacyDesktopAuthorization',
  label: nls.localize(
    'rockit/driveMigration/removeAuthorization',
    'Remove old RocKIT Google Drive authorization…',
  ),
}

@injectable()
export class LegacyDriveMigrationContribution
  implements FrontendApplicationContribution, CommandContribution, MenuContribution {
  @inject(DataSourceService) protected readonly dataSources: DataSourceService
  @inject(WorkspaceService) protected readonly workspaceService: WorkspaceService
  @inject(WorkspaceServer) protected readonly workspaceServer: WorkspaceServer
  @inject(AppStateService) protected readonly appState: AppStateService
  @inject(FileService) protected readonly fileService: FileService
  @inject(CommandService) protected readonly commands: CommandService
  @inject(MessageService) protected readonly messages: MessageService
  @inject(CredentialsService) protected readonly credentials: CredentialsService
  @inject(PluginServer) protected readonly pluginServer: PluginServer

  protected promptShown = false
  protected recentLegacyWorkspaces: URI[] = []

  registerCommands(commands: CommandRegistry): void {
    commands.registerCommand(MigrateLegacyDriveCommand, {
      execute: () => this.migrateNext(),
      isEnabled: () => this.hasLegacyLocation(),
      isVisible: () => this.hasLegacyLocation(),
    })
    commands.registerCommand(RemoveLegacyDriveAuthorizationCommand, {
      execute: () => this.removeLegacyAuthorization(),
    })
  }

  registerMenus(menus: MenuModelRegistry): void {
    menus.registerMenuAction(CommonMenus.FILE, {
      commandId: MigrateLegacyDriveCommand.id,
      order: 'a12',
    })
  }

  async onStart(): Promise<void> {
    await Promise.all([this.dataSources.ready, this.workspaceService.roots])
    await this.loadRecentLegacyWorkspaces()
    await this.finishPendingWorkspaceMigration()
    if (window.localStorage.getItem(PENDING_CLEANUP_KEY) === '1') {
      await this.cleanupIfMigrationComplete()
    }
    if (this.hasLegacyLocation() && !this.promptShown) {
      this.promptShown = true
      const migrate = nls.localize('rockit/driveMigration/migrateNow', 'Migrate folder')
      const answer = await this.messages.warn(
        nls.localize(
          'rockit/driveMigration/found',
          'An older Google Drive workspace or data source was found. RocKIT now uses a folder from Google Drive for desktop. The old location is kept until you choose and validate its local counterpart.',
        ),
        migrate,
        nls.localize('rockit/driveMigration/later', 'Later'),
      )
      if (answer === migrate) {
        await this.migrateNext()
      }
    }
  }

  protected hasLegacyLocation(): boolean {
    return Boolean(this.legacyWorkspaceUri() || this.recentLegacyWorkspaces.length || this.legacyDataSources().length)
  }

  protected async loadRecentLegacyWorkspaces(): Promise<void> {
    try {
      const completed = new Set(this.migrationRecords().filter((record) =>
        record.use === 'workspace').map((record) => record.from))
      this.recentLegacyWorkspaces = (await this.workspaceServer.getRecentWorkspaces())
        .map((value) => new URI(value))
        .filter((uri) => uri.scheme === 'gdrive' && !completed.has(uri.toString()))
    } catch (error) {
      console.warn('Could not inspect recent Google Drive workspaces:', error)
    }
  }

  protected legacyDataSources(): URI[] {
    return this.dataSources.getAll().filter((uri) => uri.scheme === 'gdrive')
  }

  protected legacyWorkspaceUri(): URI | undefined {
    const root = this.workspaceService.tryGetRoots()?.[0]?.resource
    if (root?.scheme === 'gdrive') {
      return root
    }
    try {
      const raw = decodeURI(window.location.hash.replace(/^#/, ''))
      const uri = new URI(raw)
      return uri.scheme === 'gdrive' ? uri : undefined
    } catch {
      return undefined
    }
  }

  protected async migrateNext(): Promise<void> {
    const workspace = this.legacyWorkspaceUri() ?? this.recentLegacyWorkspaces[0]
    if (workspace) {
      await this.migrateWorkspace(workspace)
      return
    }
    const source = this.legacyDataSources()[0]
    if (source) {
      await this.migrateDataSource(source)
    }
  }

  protected async selectLocalFolder(use: 'workspace' | 'data-source'): Promise<URI | undefined> {
    return this.commands.executeCommand(
      ConnectGoogleDriveFolderCommand.id,
      { use, selectOnly: true },
    ) as Promise<URI | undefined>
  }

  protected async migrateWorkspace(oldUri: URI): Promise<void> {
    if (this.appState.dirty || this.appState.isRoCrateDirty(this.appState.roCrate)) {
      this.messages.warn(nls.localize(
        'rockit/driveMigration/dirty',
        'Resolve or export unsaved RO-Crate changes before changing this workspace.',
      ))
      return
    }
    if (!await this.workspaceService.isSafeToReload()) {
      return
    }
    const localUri = await this.selectLocalFolder('workspace')
    if (!localUri || !await this.validateCrate(localUri)) {
      return
    }
    if (!await this.confirmMapping(oldUri, localUri)) {
      return
    }
    try {
      this.writePending({ from: oldUri.toString(), to: localUri.toString() })
    } catch (error) {
      this.messages.error(nls.localize(
        'rockit/driveMigration/persistFailed',
        'RocKIT could not record the migration for the next window: {0}',
        error instanceof Error ? error.message : String(error),
      ))
      return
    }
    await this.commands.executeCommand(RecordGoogleDriveFolderCommand.id, localUri, 'workspace')
    this.workspaceService.open(localUri)
  }

  protected async migrateDataSource(oldUri: URI): Promise<void> {
    const localUri = await this.selectLocalFolder('data-source')
    if (!localUri || !await this.validateCrate(localUri) || !await this.confirmMapping(oldUri, localUri)) {
      return
    }
    try {
      await this.dataSources.add(localUri)
      await this.commands.executeCommand(RecordGoogleDriveFolderCommand.id, localUri, 'data-source')
      // Keep a durable recovery record before removing the old source.
      this.recordMigration(oldUri.toString(), localUri.toString(), 'data-source')
      await this.dataSources.remove(oldUri)
    } catch (error) {
      this.messages.error(nls.localize(
        'rockit/driveMigration/sourceFailed',
        'The old data source was kept because the migration could not finish: {0}',
        error instanceof Error ? error.message : String(error),
      ))
      return
    }
    await this.cleanupIfMigrationComplete()
    this.messages.info(nls.localize(
      'rockit/driveMigration/sourceComplete',
      'The local folder is now the data source. Google Drive for desktop handles cloud sync.',
    ))
  }

  protected async validateCrate(localUri: URI): Promise<boolean> {
    try {
      const metadataUri = localUri.resolve('ro-crate-metadata.json')
      const stat = await this.fileService.resolve(metadataUri)
      if (!stat.isFile) {
        throw new Error('ro-crate-metadata.json is not a file.')
      }
      const parsed = JSON.parse(await readUtf8TextFile(this.fileService, metadataUri))
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed['@graph'])) {
        throw new Error('ro-crate-metadata.json has no @graph array.')
      }
      return true
    } catch (error) {
      this.messages.error(nls.localize(
        'rockit/driveMigration/invalidCrate',
        'This local folder does not contain a readable RO-Crate. Wait for Drive for desktop to download it, then retry. {0}',
        error instanceof Error ? error.message : String(error),
      ))
      return false
    }
  }

  protected async confirmMapping(oldUri: URI, localUri: URI): Promise<boolean> {
    const useFolder = nls.localize('rockit/driveMigration/useFolder', 'Use this folder')
    const answer = await this.messages.info(
      nls.localize(
        'rockit/driveMigration/confirmMapping',
        'Confirm this is the local copy of the old Google Drive folder. Old: {0} Local: {1}. RocKIT cannot verify the Drive ID from a local path.',
        oldUri.toString(),
        localUri.path.toString(),
      ),
      useFolder,
      nls.localize('rockit/driveMigration/cancel', 'Cancel'),
    )
    return answer === useFolder
  }

  protected async finishPendingWorkspaceMigration(): Promise<void> {
    const pending = this.readPending()
    if (!pending) return
    const root = this.workspaceService.tryGetRoots()?.[0]?.resource
    if (root?.toString() !== pending.to) return
    if (!await this.validateCrate(root)) return
    try {
      this.recordMigration(pending.from, pending.to, 'workspace')
    } catch (error) {
      this.messages.error(nls.localize(
        'rockit/driveMigration/historyFailed',
        'The local workspace opened, but RocKIT could not save the old Google Drive location for recovery: {0}',
        error instanceof Error ? error.message : String(error),
      ))
      return
    }
    this.clearPending()
    await this.cleanupIfMigrationComplete()
    this.messages.info(nls.localize(
      'rockit/driveMigration/workspaceComplete',
      'The Google Drive for desktop folder opened as a local RO-Crate workspace. The old online location was retained in migration history.',
    ))
  }

  protected async cleanupIfMigrationComplete(): Promise<void> {
    if (this.hasLegacyLocation()) return
    try {
      await this.deleteLegacyCredentials()
      window.localStorage.removeItem(PENDING_CLEANUP_KEY)
    } catch (error) {
      window.localStorage.setItem(PENDING_CLEANUP_KEY, '1')
      this.messages.warn(nls.localize(
        'rockit/driveMigration/cleanupFailed',
        'The local folder migration succeeded, but the old authorization could not be removed yet. RocKIT will retry on the next launch. {0}',
        error instanceof Error ? error.message : String(error),
      ))
    }
  }

  protected async removeLegacyAuthorization(): Promise<void> {
    const remove = nls.localize('rockit/driveMigration/remove', 'Remove local authorization')
    const answer = await this.messages.warn(
      nls.localize(
        'rockit/driveMigration/removeQuestion',
        'Remove the old RocKIT Google Drive token and connection metadata from this computer? This does not revoke the grant in your Google Account.',
      ),
      remove,
      nls.localize('rockit/driveMigration/cancel', 'Cancel'),
    )
    if (answer !== remove) return
    await this.deleteLegacyCredentials()
    this.messages.info(nls.localize(
      'rockit/driveMigration/removed',
      'The old local RocKIT Google Drive authorization was removed. You can also revoke RocKIT in your Google Account settings.',
    ))
  }

  protected async deleteLegacyCredentials(): Promise<void> {
    // Theia's SecretStorage service key is hostname-extensionId. Delete by
    // key without retrieving or logging the token, including development tokens.
    await this.credentials.deletePassword(
      `${window.location.hostname}-${LEGACY_EXTENSION_ID}`,
      LEGACY_TOKEN_KEY,
    )
    const stored = await this.pluginServer.getStorageValue(
      LEGACY_EXTENSION_ID,
      undefined as any,
    ) as Record<string, unknown> | undefined
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return
    const next = { ...stored }
    delete next[LEGACY_METADATA_KEY]
    delete next[LEGACY_CHANGE_KEY]
    const saved = await this.pluginServer.setStorageValue(LEGACY_EXTENSION_ID, next, undefined as any)
    if (!saved) {
      throw new Error('The old Google Drive connection metadata could not be updated.')
    }
  }

  protected readPending(): PendingWorkspaceMigration | undefined {
    try {
      const raw = window.localStorage.getItem(PENDING_WORKSPACE_KEY)
      if (!raw) return undefined
      const parsed = JSON.parse(raw)
      return typeof parsed?.from === 'string' && typeof parsed?.to === 'string'
        ? parsed as PendingWorkspaceMigration
        : undefined
    } catch {
      return undefined
    }
  }

  protected writePending(pending: PendingWorkspaceMigration): void {
    window.localStorage.setItem(PENDING_WORKSPACE_KEY, JSON.stringify(pending))
  }

  protected clearPending(): void {
    window.localStorage.removeItem(PENDING_WORKSPACE_KEY)
  }

  protected migrationRecords(): MigrationRecord[] {
    const raw = window.localStorage.getItem(MIGRATIONS_KEY)
    const stored = raw ? JSON.parse(raw) : []
    return Array.isArray(stored) ? stored : []
  }

  protected recordMigration(from: string, to: string, use: MigrationRecord['use']): void {
    const records = this.migrationRecords().filter((record) =>
      record.from !== from || record.use !== use)
    records.push({ from, to, use, completedAt: Date.now() })
    window.localStorage.setItem(MIGRATIONS_KEY, JSON.stringify(records))
    this.recentLegacyWorkspaces = this.recentLegacyWorkspaces.filter((uri) =>
      uri.toString() !== from)
  }
}
