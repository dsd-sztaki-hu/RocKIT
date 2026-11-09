// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { MessageService, nls } from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { inject, injectable } from '@theia/core/shared/inversify'
import { AppStateService } from 'app-state/lib/browser/state/app-state-service'
import {
  GoogleDriveOAuthServer,
  GoogleDriveWriteConflict,
} from '../common/google-drive-oauth-protocol'
import { GoogleDriveRemoteReloadService } from './google-drive-remote-reload-service'

const METADATA_FILE = 'ro-crate-metadata.json'

@injectable()
export class GoogleDriveRemoteChangeMonitor {
  @inject(GoogleDriveOAuthServer)
  protected readonly driveServer: GoogleDriveOAuthServer

  @inject(GoogleDriveRemoteReloadService)
  protected readonly remoteReloadService: GoogleDriveRemoteReloadService

  @inject(MessageService)
  protected readonly messageService: MessageService

  @inject(AppStateService)
  protected readonly appStateService: AppStateService

  protected workspaceKey: string | undefined
  protected lastPromptedRevision: string | undefined
  protected activeCheck: Promise<void> | undefined
  protected activeCheckWorkspace: string | undefined
  protected generation = 0

  check(workspaceUri: URI): Promise<void> {
    const workspaceKey = workspaceUri.toString()
    if (workspaceKey !== this.workspaceKey) {
      this.workspaceKey = workspaceKey
      this.lastPromptedRevision = undefined
      ++this.generation
    }
    if (!this.activeCheck || this.activeCheckWorkspace !== workspaceKey) {
      const generation = this.generation
      const check = this.doCheck(workspaceUri, generation).finally(() => {
        if (this.activeCheck === check) {
          this.activeCheck = undefined
          this.activeCheckWorkspace = undefined
        }
      })
      this.activeCheck = check
      this.activeCheckWorkspace = workspaceKey
    }
    return this.activeCheck
  }

  clear(): void {
    this.workspaceKey = undefined
    this.lastPromptedRevision = undefined
    ++this.generation
  }

  protected async doCheck(workspaceUri: URI, generation: number): Promise<void> {
    let change: GoogleDriveWriteConflict | undefined
    try {
      change = await this.driveServer.getRemoteChange(
        workspaceUri.resolve(METADATA_FILE).toString(),
      )
    } catch (error) {
      console.warn('Could not check Google Drive metadata revision:', error)
      return
    }
    if (generation !== this.generation) {
      return
    }
    if (!change) {
      this.lastPromptedRevision = undefined
      return
    }

    const revision =
      change.revision || change.modifiedTime || `${change.name}:changed`
    const crate = this.appStateService.roCrate
    if (!crate || !this.appStateService.isRoCrateDirty(crate)) {
      // A tree event is not guaranteed to reload the open editor (for example
      // when the status refresh and the file watcher run concurrently).
      // Adopt the remote revision explicitly while there are no local edits.
      if (revision === this.lastPromptedRevision) {
        return
      }
      if (generation !== this.generation || workspaceUri.toString() !== this.workspaceKey) {
        return
      }
      // A local edit may have arrived during the Drive request.
      const currentCrate = this.appStateService.roCrate
      if (currentCrate && this.appStateService.isRoCrateDirty(currentCrate)) {
        // Leave this revision available for the next check's merge prompt.
        return
      }
      try {
        await this.remoteReloadService.reload(undefined, true)
        this.lastPromptedRevision = revision
      } catch (error) {
        console.warn('Could not reload changed Google Drive metadata:', error)
      }
      return
    }
    if (revision === this.lastPromptedRevision) {
      return
    }
    this.lastPromptedRevision = revision

    const reviewMerge = nls.localize(
      'rockit/dataSources/googleDriveRemoteChangeReviewMerge',
      'Review merge',
    )
    const reload = nls.localize(
      'rockit/dataSources/googleDriveRemoteChangeReloadDiscard',
      'Discard & reload',
    )
    const choice = await this.messageService.warn(
      nls.localize(
        'rockit/dataSources/googleDriveRemoteChangeDetected',
        'ro-crate-metadata.json changed in Google Drive while local edits are open. Merge to review the combined crate before saving, or reload and discard local edits.',
      ),
      reviewMerge,
      reload,
    )
    // A notification can outlive its workspace or the edit it refers to.
    if (generation !== this.generation || workspaceUri.toString() !== this.workspaceKey) {
      return
    }
    if (choice !== reload && choice !== reviewMerge) {
      return
    }

    try {
      if (choice === reviewMerge) {
        const currentCrate = this.appStateService.roCrate
        if (!currentCrate) {
          throw new Error('The open RO-Crate is no longer available.')
        }
        const snapshot = this.appStateService.getRoCrateSnapshotJson()
        if (!snapshot) {
          throw new Error('The original RO-Crate is no longer available. Reload from Google Drive before merging.')
        }
        const preview = await this.driveServer.previewMetadataMerge(
          workspaceUri.resolve(METADATA_FILE).toString(),
          new TextEncoder().encode(JSON.stringify(currentCrate)),
          new TextEncoder().encode(snapshot),
        )
        if (generation !== this.generation || workspaceUri.toString() !== this.workspaceKey) {
          return
        }
        if (preview.status === 'conflict') {
          const paths = preview.conflict.conflictingPaths?.join(', ')
          throw new Error(paths
            ? `Drive and local changes overlap at ${paths}.`
            : 'The Google Drive changes could not be merged automatically.')
        }
        if (preview.status === 'current') {
          throw new Error('The Drive revision changed during the merge check. Refresh and try again.')
        }
        await this.remoteReloadService.previewMerge(
          workspaceUri.toString(),
          preview.metadataJson,
          currentCrate,
        )
        await this.driveServer.acceptMetadataMergePreview(
          workspaceUri.resolve(METADATA_FILE).toString(),
          preview.revision,
        )
        this.lastPromptedRevision = preview.revision
        await this.messageService.info(
          nls.localize(
            'rockit/dataSources/googleDriveMergePreviewReady',
            'The combined RO-Crate is shown. Review it, then save to upload it to Google Drive.',
          ),
          { timeout: 6000 },
        )
      } else {
        await this.remoteReloadService.reload()
        this.lastPromptedRevision = undefined
        await this.messageService.info(
          nls.localize(
            'rockit/dataSources/googleDriveRemoteChangeReloaded',
            'Reloaded the newer Google Drive metadata.',
          ),
          { timeout: 4000 },
        )
      }
    } catch (error) {
      this.lastPromptedRevision = undefined
      const detail = error instanceof Error ? ` ${error.message}` : ''
      await this.messageService.error(
        choice === reviewMerge
          ? nls.localize(
              'rockit/dataSources/googleDriveMergePreviewFailed',
              'Could not preview the combined RO-Crate.{0}',
              detail,
            )
          : nls.localize(
              'rockit/dataSources/googleDriveRemoteChangeReloadFailed',
              'Could not reload the newer Google Drive metadata.{0}',
              detail,
            ),
      )
    }
  }
}
