// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import {
  MessageService,
  nls,
  PreferenceScope,
  PreferenceService,
} from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { inject, injectable } from '@theia/core/shared/inversify'
import { AppStateService } from 'app-state/lib/browser/state/app-state-service'
import {
  GoogleDriveOAuthServer,
  GoogleDriveWriteConflict,
} from '../common/google-drive-oauth-protocol'
import { GoogleDriveRemoteReloadService } from './google-drive-remote-reload-service'
import {
  RemoteChangesReviewService,
  RemoteReviewPreview,
} from './remote-changes-review-service'
import {
  DataSourcesPreferences,
  GoogleDriveRemoteMetadataAction,
} from '../common/data-sources-preferences'

const METADATA_FILE = 'ro-crate-metadata.json'

@injectable()
export class GoogleDriveRemoteChangeMonitor {
  @inject(GoogleDriveOAuthServer)
  protected readonly driveServer: GoogleDriveOAuthServer

  @inject(GoogleDriveRemoteReloadService)
  protected readonly remoteReloadService: GoogleDriveRemoteReloadService

  @inject(RemoteChangesReviewService)
  protected readonly changesReviewService: RemoteChangesReviewService

  @inject(MessageService)
  protected readonly messageService: MessageService

  @inject(AppStateService)
  protected readonly appStateService: AppStateService

  @inject(DataSourcesPreferences)
  protected readonly preferences: DataSourcesPreferences

  @inject(PreferenceService)
  protected readonly preferenceService: PreferenceService

  protected workspaceKey: string | undefined
  protected lastPromptedRevision: string | undefined
  protected activeCheck: Promise<void> | undefined
  protected activeCheckWorkspace: string | undefined
  protected generation = 0

  check(workspaceUri: URI, revealPending = false): Promise<void> {
    const workspaceKey = workspaceUri.toString()
    if (workspaceKey !== this.workspaceKey) {
      this.workspaceKey = workspaceKey
      this.lastPromptedRevision = undefined
      ++this.generation
    }
    if (!this.activeCheck || this.activeCheckWorkspace !== workspaceKey) {
      const generation = this.generation
      const check = this.doCheck(workspaceUri, generation, revealPending).finally(() => {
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

  protected async doCheck(
    workspaceUri: URI,
    generation: number,
    revealPending: boolean,
  ): Promise<void> {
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
    if (!crate) {
      return
    }
    if (revision === this.lastPromptedRevision) {
      if (
        revealPending &&
        this.changesReviewService.current?.preview.revision === revision
      ) {
        await this.changesReviewService.reopen()
      }
      return
    }
    this.lastPromptedRevision = revision

    const dirty = this.appStateService.isRoCrateDirty(crate)

    const reviewMerge = nls.localize(
      'rockit/remoteStorage/googleDriveRemoteChangeReviewMerge',
      'Review merge',
    )
    const alwaysMerge = nls.localize(
      'rockit/remoteStorage/googleDriveRemoteChangeAlwaysMerge',
      'Always merge',
    )
    const reload = nls.localize(
      'rockit/remoteStorage/googleDriveRemoteChangeReloadDiscard',
      'Discard & reload',
    )
    const automaticMerge =
      this.preferences[GoogleDriveRemoteMetadataAction] === 'merge'
    const choice = automaticMerge
      ? reviewMerge
      : await this.messageService.warn(
          dirty
            ? nls.localize(
                'rockit/remoteStorage/googleDriveRemoteChangeDetected',
                'ro-crate-metadata.json changed in Google Drive while local edits are open. Merge to review the combined crate before saving, or reload and discard local edits.',
              )
            : nls.localize(
                'rockit/remoteStorage/googleDriveRemoteChangeDetectedClean',
                'ro-crate-metadata.json changed in Google Drive. Review the change before saving it as the current RO-Crate, or reload it directly.',
              ),
          reviewMerge,
          alwaysMerge,
          reload,
        )
    // A notification can outlive its workspace or the edit it refers to.
    if (generation !== this.generation || workspaceUri.toString() !== this.workspaceKey) {
      return
    }
    if (choice !== reload && choice !== reviewMerge && choice !== alwaysMerge) {
      return
    }

    try {
      if (choice === alwaysMerge) {
        await this.preferenceService.set(
          GoogleDriveRemoteMetadataAction,
          'merge',
          PreferenceScope.User,
        )
      }
      if (choice === reviewMerge || choice === alwaysMerge) {
        const currentCrate = this.appStateService.roCrate
        if (!currentCrate) {
          throw new Error('The open RO-Crate is no longer available.')
        }
        const snapshot = this.appStateService.getRoCrateSnapshotJson()
        if (!snapshot) {
          throw new Error('The original RO-Crate is no longer available. Reload from Google Drive before merging.')
        }
        const localContent = new TextEncoder().encode(JSON.stringify(currentCrate))
        const baseContent = new TextEncoder().encode(snapshot)
        const preview = await this.driveServer.previewMetadataMerge(
          workspaceUri.resolve(METADATA_FILE).toString(),
          localContent,
          baseContent,
        )
        if (generation !== this.generation || workspaceUri.toString() !== this.workspaceKey) {
          return
        }
        let reviewPreview: RemoteReviewPreview
        if (preview.status === 'conflict') {
          if (
            !preview.revision ||
            preview.localChangeCount === undefined ||
            preview.remoteChangeCount === undefined ||
            !preview.changes
          ) {
            throw new Error('The Google Drive changes could not be merged automatically.')
          }
          reviewPreview = {
            ...preview,
            revision: preview.revision,
            localChangeCount: preview.localChangeCount,
            remoteChangeCount: preview.remoteChangeCount,
            changes: preview.changes,
          }
        } else if (preview.status === 'current') {
          throw new Error('The Drive revision changed during the merge check. Refresh and try again.')
        } else {
          reviewPreview = preview
        }
        await this.changesReviewService.showReview({
          providerId: 'google-drive',
          providerLabel: 'Google Drive',
          workspaceUri: workspaceUri.toString(),
          metadataUri: workspaceUri.resolve(METADATA_FILE).toString(),
          modifiedTime: change.modifiedTime,
          preview: reviewPreview,
          expectedCrate: currentCrate,
          localContent,
          baseContent,
          applyImmediately: automaticMerge || choice === alwaysMerge,
        })
        this.lastPromptedRevision = reviewPreview.revision
      } else {
        await this.remoteReloadService.reload()
        this.lastPromptedRevision = revision
        await this.messageService.info(
          nls.localize(
            'rockit/remoteStorage/googleDriveRemoteChangeReloaded',
            'Reloaded the newer Google Drive metadata.',
          ),
          { timeout: 4000 },
        )
      }
    } catch (error) {
      this.lastPromptedRevision = undefined
      const detail = error instanceof Error ? ` ${error.message}` : ''
      await this.messageService.error(
        choice === reviewMerge || choice === alwaysMerge
          ? nls.localize(
              'rockit/remoteStorage/googleDriveMergePreviewFailed',
              'Could not preview the combined RO-Crate.{0}',
              detail,
            )
          : nls.localize(
              'rockit/remoteStorage/googleDriveRemoteChangeReloadFailed',
              'Could not reload the newer Google Drive metadata.{0}',
              detail,
            ),
      )
    }
  }
}
