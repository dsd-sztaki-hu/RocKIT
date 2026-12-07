// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { nls } from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { inject, injectable, optional } from '@theia/core/shared/inversify'
import { FileService } from '@theia/filesystem/lib/browser/file-service'
import { AppStateService } from 'app-state/lib/browser/state/app-state-service'
import {
  DesktopMountedMetadataSaveGuard,
  RemoteStorageSaveCoordinator,
  RemoteStorageSaveTarget,
} from 'remote-storage/lib/browser/remote-storage-save-api'
import {
  RoCrateHtmlGenerator,
  writeJsonObjectFile,
  writeUtf8TextFile,
} from 'rockit-common/lib/browser'
import { LoadMaskService } from 'rockit-loadmask/lib/browser/loadmask-service'

const FULL_PREVIEW_ENTITY_LIMIT = 5_000

export interface RoCratePersistenceResult {
  previewLimited: boolean
  remoteAction?: 'merged' | 'reloaded'
  remoteTarget?: RemoteStorageSaveTarget
}

@injectable()
export class RoCratePersistenceService {
  @inject(FileService)
  protected readonly fileService: FileService

  @inject(RoCrateHtmlGenerator)
  protected readonly htmlGenerator: RoCrateHtmlGenerator

  @inject(LoadMaskService)
  protected readonly loadMaskService: LoadMaskService

  @inject(AppStateService)
  protected readonly appStateService: AppStateService

  @inject(RemoteStorageSaveCoordinator)
  protected readonly remoteSaveCoordinator: RemoteStorageSaveCoordinator

  @inject(DesktopMountedMetadataSaveGuard)
  @optional()
  protected readonly desktopSaveGuard?: DesktopMountedMetadataSaveGuard

  async write(
    rootUri: URI,
    crate: Record<string, unknown>,
  ): Promise<RoCratePersistenceResult> {
    if (this.appStateService.roCrateStructuralErrors.length > 0) {
      throw new Error('Repair RO-Crate structural errors before saving.')
    }
    if (this.activeWrite) {
      return this.activeWrite
    }
    this.activeWrite = this.doWrite(rootUri, crate)
    try {
      return await this.activeWrite
    } finally {
      this.activeWrite = undefined
    }
  }

  protected activeWrite?: Promise<RoCratePersistenceResult>

  protected async doWrite(
    rootUri: URI,
    crate: Record<string, unknown>,
  ): Promise<RoCratePersistenceResult> {
    const metadataUri = rootUri.resolve('ro-crate-metadata.json')
    const localPreparation = await this.desktopSaveGuard?.prepareWrite(metadataUri)
    let savedCrate = localPreparation?.crate ?? crate
    let graph = Array.isArray(savedCrate['@graph']) ? savedCrate['@graph'] : []
    let isLarge = graph.length > FULL_PREVIEW_ENTITY_LIMIT
    const remoteSave = this.remoteSaveCoordinator.handles(rootUri)
      ? await this.remoteSaveCoordinator.prepareSave(
          metadataUri,
          `${JSON.stringify(savedCrate, undefined, 2)}\n`,
        )
      : undefined
    const remoteTarget = remoteSave
      ? {
          providerId: remoteSave.providerId,
          providerLabel: remoteSave.providerLabel,
        }
      : undefined
    let remoteAction: RoCratePersistenceResult['remoteAction']
    const loadMask = this.loadMaskService.show({
      message: remoteSave
        ? nls.localize(
            'rockit/saveRoCrate/savingRemote',
            'Saving RO-Crate to {0}…',
            remoteSave.providerLabel,
          )
        : nls.localize('rockit/saveRoCrate/saving', 'Saving RO-Crate...'),
      delay: isLarge ? 0 : undefined,
    })
    this.appStateService.beginRoCrateSave()

    try {
      if (isLarge) {
        await this.waitForLoadMaskPaint()
      }

      try {
        if (remoteSave?.transport === 'provider-operation') {
          loadMask.update({
            message: nls.localize(
              'rockit/saveRoCrate/savingRemoteMetadata',
              'Uploading RO-Crate metadata to {0}…',
              remoteSave.providerLabel,
            ),
            progress: null,
          })
          const completion = await this.remoteSaveCoordinator.writePrepared(remoteSave)
          if (completion.status !== 'written') {
            throw completion.status === 'failed'
              ? completion.error
              : new Error(`Unexpected remote save result: ${completion.status}`)
          }
        } else {
          await writeJsonObjectFile(
            this.fileService,
            metadataUri,
            savedCrate,
            (worked, total) => {
              loadMask.update({
                message: remoteSave
                  ? nls.localize(
                      'rockit/saveRoCrate/savingRemoteMetadata',
                      'Uploading RO-Crate metadata to {0}…',
                      remoteSave.providerLabel,
                    )
                  : nls.localize(
                      'rockit/saveRoCrate/savingMetadata',
                      'Saving RO-Crate metadata...',
                    ),
                progress: { worked, total },
              })
            },
            localPreparation?.options,
          )
          if (localPreparation) {
            await this.desktopSaveGuard?.completeWrite(metadataUri, savedCrate)
          }
        }
        if (remoteSave?.transport === 'filesystem') {
          await this.remoteSaveCoordinator.completeSave(metadataUri, {
            status: 'written',
          })
        }
      } catch (error) {
        if (!remoteSave) {
          throw error
        }
        const completion = await this.remoteSaveCoordinator.completeSave(metadataUri, {
          status: 'failed',
          error,
        })
        if (completion.status === 'failed') {
          throw completion.error
        }
        if (completion.status === 'reloaded') {
          return {
            previewLimited: false,
            remoteAction: 'reloaded',
            remoteTarget,
          }
        }
        if (completion.status !== 'merged') {
          throw error
        }
        remoteAction = 'merged'
        // The provider uploaded and loaded the exact merged JSON. Complete
        // this save using it, rather than treating the successful merge as a
        // failed save or snapshotting the original local input again.
        const mergedCrate = this.appStateService.roCrate
        if (!mergedCrate) {
          throw error
        }
        savedCrate = mergedCrate
        graph = Array.isArray(savedCrate['@graph']) ? savedCrate['@graph'] : []
        isLarge = graph.length > FULL_PREVIEW_ENTITY_LIMIT
      }

      loadMask.update({
        message: remoteSave
          ? nls.localize(
              'rockit/saveRoCrate/savingRemotePreview',
              'Uploading RO-Crate preview to {0}…',
              remoteSave.providerLabel,
            )
          : nls.localize(
              'rockit/saveRoCrate/savingPreview',
              'Saving RO-Crate preview...',
            ),
        progress: null,
      })
      const previewUri = rootUri.resolve('ro-crate-preview.html')
      const preview = isLarge
        ? this.createLimitedPreview(graph.length)
        : this.htmlGenerator.generate(savedCrate)
      await writeUtf8TextFile(this.fileService, previewUri, preview)

      this.appStateService.markRoCrateSaved(savedCrate)

      return remoteTarget
        ? { previewLimited: isLarge, remoteAction, remoteTarget }
        : { previewLimited: isLarge }
    } finally {
      this.appStateService.endRoCrateSave()
      loadMask.dispose()
    }
  }

  protected createLimitedPreview(entityCount: number): string {
    const locale = nls.isSelectedLocale('hu') ? 'hu' : 'en'
    const title = nls.localize('rockit/roCratePreview/title', 'RO-Crate Preview')
    const entityCountText = entityCount.toLocaleString(locale)
    const entitySummary = nls.localize(
      'rockit/roCratePreview/entitySummary',
      'This crate contains {0} entities.',
      entityCountText,
    )
    const limitedPreview = nls.localize(
      'rockit/roCratePreview/limitedPreview',
      'The full HTML preview was not generated because the crate is too large. See {0}.',
      '<a href="ro-crate-metadata.json">ro-crate-metadata.json</a>',
    )
    return `<!doctype html>
<html lang="${locale}"><head><meta charset="utf-8"><title>${title}</title></head>
<body><h1>${title}</h1><p>${entitySummary}</p>
<p>${limitedPreview}</p></body></html>\n`
  }

  protected async waitForLoadMaskPaint(): Promise<void> {
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) {
          return
        }
        settled = true
        resolve()
      }
      setTimeout(finish, 50)
      requestAnimationFrame(() => requestAnimationFrame(finish))
    })
  }
}
