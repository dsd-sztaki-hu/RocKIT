// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { ApplicationShell, CommonCommands, CommonMenus } from '@theia/core/lib/browser'
import { SaveableService } from '@theia/core/lib/browser/saveable-service'
import type { Widget } from '@theia/core/lib/browser'
import {
  Command,
  CommandContribution,
  CommandRegistry,
  MenuContribution,
  MenuModelRegistry,
  MessageService,
  nls,
} from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { inject, injectable } from '@theia/core/shared/inversify'
import { EditorWidget } from '@theia/editor/lib/browser'
import { FileService } from '@theia/filesystem/lib/browser/file-service'
import { WorkspaceService } from '@theia/workspace/lib/browser'
import { AppStateService } from 'app-state/lib/browser/state/app-state-service'
import { RemoteStorageSaveCoordinator } from 'remote-storage/lib/browser/remote-storage-save-api'
import { withDefaultIgnoredEntries, writeUtf8TextFile } from 'rockit-common/lib/browser'
import {
  ROCKIT_IGNORE_DIR,
  ROCKIT_IGNORE_FILE,
} from 'rockit-common/lib/common/ro-crate-technical-files'
import { RoCratePersistenceService } from './ro-crate-persistence-service'

const RO_CRATE_EDITOR_ID = 'rocrate-editor-widget'
const STRUCTURE_PANEL_ID = 'dataset-panel:widget'
const RO_CRATE_SAVE_PANEL_IDS = new Set([
  'theia-examples:treeview-example-view',
  'files',
  'explorer-view-container',
])

export const SaveRoCrateCommand: Command = {
  id: 'ro-crate.save',
  label: nls.localize('rockit/saveRoCrate/command', 'Save RO-Crate'),
}

@injectable()
export class SaveRoCrateContribution implements CommandContribution, MenuContribution {
  @inject(MessageService)
  protected readonly messageService!: MessageService

  @inject(AppStateService)
  protected readonly appStateService!: AppStateService

  @inject(FileService)
  protected readonly fileService!: FileService

  @inject(WorkspaceService)
  protected readonly workspaceService!: WorkspaceService

  @inject(ApplicationShell)
  protected readonly shell!: ApplicationShell

  @inject(RoCratePersistenceService)
  protected readonly persistenceService!: RoCratePersistenceService

  @inject(SaveableService)
  protected readonly saveableService!: SaveableService

  @inject(RemoteStorageSaveCoordinator)
  protected readonly remoteSaveCoordinator!: RemoteStorageSaveCoordinator

  registerCommands(registry: CommandRegistry): void {
    registry.registerCommand(SaveRoCrateCommand, {
      execute: () => this.doSave(),
      isEnabled: () => this.appStateService.roCrateStructuralErrors.length === 0,
    })

    registry.unregisterCommand(CommonCommands.SAVE.id)
    registry.registerCommand(CommonCommands.SAVE, {
      execute: () => this.handleSave(),
      isEnabled: () => {
        const widget = this.getActiveWidget()
        return widget instanceof EditorWidget || this.isRoCrateSaveTarget(widget)
      },
    })
  }

  private async handleSave(): Promise<void> {
    const widget = this.getActiveWidget()
    if (this.isRoCrateSaveTarget(widget)) {
      await this.doSave(widget)
      return
    }
    if (widget instanceof EditorWidget) {
      await this.saveableService.save(widget)
    }
  }

  private getActiveWidget(): Widget | undefined {
    return this.shell.activeWidget ?? this.shell.currentWidget
  }

  private isRoCrateSaveTarget(widget: Widget | undefined): boolean {
    const id = widget?.id ?? ''
    return id.startsWith(RO_CRATE_EDITOR_ID) ||
      id.startsWith(`${STRUCTURE_PANEL_ID}:`) ||
      RO_CRATE_SAVE_PANEL_IDS.has(id)
  }

  private async doSave(widget = this.getActiveWidget()): Promise<void> {
    if (this.appStateService.roCrateStructuralErrors.length > 0) {
      this.messageService.warn('Repair RO-Crate structural errors before saving.')
      return
    }
    if (widget?.id.startsWith(RO_CRATE_EDITOR_ID)) {
      await this.saveableService.save(widget)
      return
    }

    const roots = this.workspaceService.tryGetRoots()
    if (!roots || roots.length === 0) return

    const rootUri = roots[0].resource
    const remoteTarget = this.remoteSaveCoordinator.target(rootUri)
    const crateData = this.appStateService.roCrate
    const ignoredEntries = this.appStateService.ignoreList

    try {
      let remoteAction: 'merged' | 'reloaded' | undefined
      if (crateData) {
        const result = await this.persistenceService.write(rootUri, crateData)
        remoteAction = result.remoteAction
      }

      if (remoteAction === 'reloaded') {
        await this.messageService.info(
          nls.localize(
            'rockit/saveRoCrate/reloadedRemote',
            'Reloaded the newer {0} version. Unsaved local metadata changes were discarded.',
            remoteTarget?.providerLabel ??
              nls.localize('rockit/remoteStorage/provider', 'remote storage'),
          ),
          { timeout: 5000 },
        )
        return
      }

      if (Array.isArray(ignoredEntries)) {
        await this.persistIgnoredEntries(rootUri, ignoredEntries)
      }

      if (crateData && Array.isArray(ignoredEntries)) {
        await this.messageService.info(
          remoteTarget
            ? nls.localize(
                'rockit/saveRoCrate/savedAllRemote',
                'RO-Crate, HTML preview, and ignored rules saved to {0}.',
                remoteTarget.providerLabel,
              )
            : nls.localize(
                'rockit/saveRoCrate/savedAll',
                'RO-Crate, HTML preview, and ignored rules saved!',
              ),
          {
            timeout: 3000,
          },
        )
      } else if (crateData) {
        await this.messageService.info(
          remoteTarget
            ? nls.localize(
                'rockit/saveRoCrate/savedCrateRemote',
                'RO-Crate and HTML preview saved to {0}.',
                remoteTarget.providerLabel,
              )
            : nls.localize(
                'rockit/saveRoCrate/savedCrate',
                'RO-Crate and HTML preview file saved!',
              ),
          { timeout: 3000 },
        )
      } else if (Array.isArray(ignoredEntries)) {
        await this.messageService.info(
          remoteTarget
            ? nls.localize(
                'rockit/saveRoCrate/savedIgnoredRemote',
                'Ignored rules saved to {0}.',
                remoteTarget.providerLabel,
              )
            : nls.localize('rockit/saveRoCrate/savedIgnored', 'Ignored rules saved!'),
          { timeout: 3000 },
        )
      }

      // Persistence owns the saved snapshot, which may be a merged crate.
    } catch (error) {
      await this.messageService.error(
        remoteTarget
          ? nls.localize(
              'rockit/saveRoCrate/failedRemote',
              'Could not save the RO-Crate to {0}: {1}',
              remoteTarget.providerLabel,
              String(error),
            )
          : nls.localize('rockit/saveRoCrate/failed', 'Save failed: {0}', String(error)),
      )
    }
  }

  protected async persistIgnoredEntries(
    rootUri: URI,
    entries: readonly string[],
  ): Promise<void> {
    const normalized = withDefaultIgnoredEntries(entries)
    const rockitUri = rootUri.resolve(ROCKIT_IGNORE_DIR)
    if (!(await this.fileService.exists(rockitUri))) {
      await this.fileService.createFolder(rockitUri)
    }
    const ignoredUri = rockitUri.resolve(ROCKIT_IGNORE_FILE)
    const payload = normalized.length ? `${normalized.join('\n')}\n` : ''
    await writeUtf8TextFile(this.fileService, ignoredUri, payload)
    this.appStateService.ignoreList = normalized
    this.appStateService.setIgnoreListSnapshot(normalized)
  }

  registerMenus(menus: MenuModelRegistry): void {
    menus.registerMenuAction(CommonMenus.FILE_SAVE, {
      commandId: SaveRoCrateCommand.id,
      label: SaveRoCrateCommand.label,
      order: 'a11',
    })
  }
}
