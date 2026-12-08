// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'
import { nls } from '@theia/core/lib/common'
import { inject, injectable } from '@theia/core/shared/inversify'
import { FileService } from '@theia/filesystem/lib/browser/file-service'
import { AppStateService } from 'app-state/lib/browser/state/app-state-service'
import {
  FULL_PREVIEW_ENTITY_LIMIT,
  RoCrateHtmlGenerator,
  writeRoCrateFiles,
} from 'rockit-common/lib/browser'
import { LoadMaskService } from 'rockit-loadmask/lib/browser/loadmask-service'

export interface RoCratePersistenceResult {
  previewLimited: boolean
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
    const graph = Array.isArray(crate['@graph']) ? crate['@graph'] : []
    const isLarge = graph.length > FULL_PREVIEW_ENTITY_LIMIT
    const loadMask = this.loadMaskService.show({
      message: nls.localize('rockit/saveRoCrate/saving', 'Saving RO-Crate...'),
      delay: isLarge ? 0 : undefined,
    })
    this.appStateService.beginRoCrateSave()

    try {
      if (isLarge) {
        await this.waitForLoadMaskPaint()
      }

      const result = await writeRoCrateFiles(
        this.fileService,
        rootUri,
        crate,
        this.htmlGenerator,
        (worked, total) => {
          loadMask.update({
            message: nls.localize(
              'rockit/saveRoCrate/savingMetadata',
              'Saving RO-Crate metadata...',
            ),
            progress: { worked, total },
          })
        },
        () => loadMask.update({
          message: nls.localize(
            'rockit/saveRoCrate/savingPreview',
            'Saving RO-Crate preview...',
          ),
          progress: null,
        }),
      )

      this.appStateService.markRoCrateSaved(crate)

      return result
    } finally {
      this.appStateService.endRoCrateSave()
      loadMask.dispose()
    }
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
