// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { FrontendApplicationContribution } from '@theia/core/lib/browser'
import {
  MessageService,
  nls,
  PreferenceScope,
  PreferenceService,
} from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { inject, injectable } from '@theia/core/shared/inversify'
import { WorkspaceService } from '@theia/workspace/lib/browser'
import { AppStateService } from 'app-state/lib/browser/state/app-state-service'
import {
  DataSourcesPreferences,
  RemoteStorageRemoteMetadataAction,
} from '../common/data-sources-preferences'
import { RemoteResourceIdentity } from '../common/remote-resource-identity'
import { RemoteStorageChangesReport } from '../common/remote-storage-provider-protocol'
import { RemoteChangesReviewService } from './remote-changes-review-service'
import {
  RemoteMergePreview,
  RemoteStorageMergeService,
} from './remote-storage-merge-service'
import { RemoteStorageProviderRegistry } from './remote-storage-provider-registry'
import { RemoteStorageReloadService } from './remote-storage-reload-service'
import { RemoteStorageRevisionService } from './remote-storage-revision-service'

const METADATA_FILE = 'ro-crate-metadata.json'

interface PreparedRemoteChange {
  preview: RemoteMergePreview
  remoteIdentity: RemoteResourceIdentity
}

/** Turns provider change reports into application-owned metadata review. */
@injectable()
export class RemoteStorageChangeMonitor implements FrontendApplicationContribution {
  @inject(RemoteStorageProviderRegistry)
  protected readonly providers: RemoteStorageProviderRegistry

  @inject(WorkspaceService)
  protected readonly workspaceService: WorkspaceService

  @inject(RemoteStorageMergeService)
  protected readonly mergeService: RemoteStorageMergeService

  @inject(RemoteStorageReloadService)
  protected readonly remoteReloadService: RemoteStorageReloadService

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

  @inject(RemoteStorageRevisionService)
  protected readonly revisionService: RemoteStorageRevisionService

  protected activeCheck: Promise<void> | undefined
  protected lastPromptedRevision: string | undefined

  onStart(): void {
    this.providers.onDidReportChanges((report) => this.handleReport(report))
    this.workspaceService.onWorkspaceChanged(() => {
      this.lastPromptedRevision = undefined
    })
  }

  revealPending(): Promise<void> {
    return this.changesReviewService.current
      ? this.changesReviewService.reopen()
      : Promise.resolve()
  }

  protected handleReport(report: RemoteStorageChangesReport): void {
    const workspace = this.workspaceService.workspace?.resource
    const provider = workspace ? this.providers.getByScheme(workspace.scheme) : undefined
    if (!workspace || provider?.id !== report.providerId) return
    const metadataChange = report.page.changes.find(
      (change) =>
        change.resourceKind === 'file' &&
        change.identity.path.replace(/^\//, '') === METADATA_FILE &&
        change.kind !== 'deleted',
    )
    if (!metadataChange) return
    if (
      metadataChange.identity.rootId !== report.root.rootId ||
      metadataChange.identity.accountId !== report.root.accountId
    ) {
      return
    }
    const check = this.reviewChange(
      workspace,
      provider.id,
      provider.displayName,
      metadataChange.identity.revision,
    )
    this.activeCheck = check
    const clear = () => {
      if (this.activeCheck === check) this.activeCheck = undefined
    }
    void check.then(clear, (error) => {
      clear()
      console.warn('Could not review a remote metadata change:', error)
    })
  }

  protected async reviewChange(
    workspaceUri: URI,
    providerId: string,
    providerLabel: string,
    revision: string,
  ): Promise<void> {
    const metadataUri = workspaceUri.resolve(METADATA_FILE)
    const accepted = await this.revisionService.acceptedIdentity(metadataUri)
    if (accepted?.revision === revision) return
    if (this.lastPromptedRevision === revision) {
      await this.revealPending()
      return
    }
    const currentCrate = this.appStateService.roCrate
    const snapshot = this.appStateService.getRoCrateSnapshotJson()
    if (!currentCrate || !snapshot) return

    this.lastPromptedRevision = revision
    const dirty = this.appStateService.isRoCrateDirty(currentCrate)
    const localContent = new TextEncoder().encode(JSON.stringify(currentCrate))
    const baseContent = new TextEncoder().encode(snapshot)
    let prepared: PreparedRemoteChange | undefined
    try {
      prepared = await this.prepareRemoteChange(
        metadataUri,
        localContent,
        baseContent,
        providerLabel,
      )
      if (!this.hasUnrepresentedRemoteChanges(prepared.preview)) {
        await this.revisionService.acceptEquivalent(
          metadataUri,
          prepared.preview.revision,
        )
        return
      }
    } catch {
      // Keep the existing prompt/reload path available when the preflight
      // comparison itself cannot be completed. Review will report its error.
      prepared = undefined
    }

    const reviewMerge = nls.localize(
      'rockit/remoteStorage/remoteChangeReviewMerge',
      'Review merge',
    )
    const alwaysMerge = nls.localize(
      'rockit/remoteStorage/remoteChangeAlwaysMerge',
      'Always merge',
    )
    const reload = nls.localize(
      'rockit/remoteStorage/remoteChangeReloadDiscard',
      'Discard & reload',
    )
    const automaticMerge = this.preferences[RemoteStorageRemoteMetadataAction] === 'merge'
    const choice = automaticMerge
      ? reviewMerge
      : await this.messageService.warn(
          dirty
            ? nls.localize(
                'rockit/remoteStorage/remoteChangeDetected',
                'ro-crate-metadata.json changed in {0} while local edits are open. Merge to review the combined crate before saving, or reload and discard local edits.',
                providerLabel,
              )
            : nls.localize(
                'rockit/remoteStorage/remoteChangeDetectedClean',
                'ro-crate-metadata.json changed in {0}. Review the change before saving it as the current RO-Crate, or reload it directly.',
                providerLabel,
              ),
          reviewMerge,
          alwaysMerge,
          reload,
        )
    if (choice !== reload && choice !== reviewMerge && choice !== alwaysMerge) return

    try {
      if (choice === alwaysMerge) {
        await this.preferenceService.set(
          RemoteStorageRemoteMetadataAction,
          'merge',
          PreferenceScope.User,
        )
      }
      if (choice === reviewMerge || choice === alwaysMerge) {
        prepared ??= await this.prepareRemoteChange(
          metadataUri,
          localContent,
          baseContent,
          providerLabel,
        )
        await this.changesReviewService.showReview({
          providerId,
          providerLabel,
          workspaceUri: workspaceUri.toString(),
          metadataUri: metadataUri.toString(),
          preview: prepared.preview,
          expectedCrate: currentCrate,
          localContent,
          baseContent,
          remoteIdentity: prepared.remoteIdentity,
          applyImmediately: automaticMerge || choice === alwaysMerge,
        })
        this.lastPromptedRevision = prepared.preview.revision
      } else {
        await this.remoteReloadService.reload()
        await this.revisionService.observeLoaded(metadataUri)
        await this.messageService.info(
          nls.localize(
            'rockit/remoteStorage/remoteChangeReloaded',
            'Reloaded the newer metadata from {0}.',
            providerLabel,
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
              'rockit/remoteStorage/mergePreviewFailed',
              'Could not preview the combined RO-Crate.{0}',
              detail,
            )
          : nls.localize(
              'rockit/remoteStorage/remoteChangeReloadFailed',
              'Could not reload the newer remote metadata.{0}',
              detail,
            ),
      )
    }
  }

  protected hasUnrepresentedRemoteChanges(preview: RemoteMergePreview): boolean {
    return preview.changes.some(
      (change) => change.source === 'remote' || change.source === 'conflict',
    )
  }

  protected async prepareRemoteChange(
    metadataUri: URI,
    localContent: Uint8Array,
    baseContent: Uint8Array,
    providerLabel: string,
  ): Promise<PreparedRemoteChange> {
    const preview = await this.mergeService.preview(
      metadataUri,
      localContent,
      baseContent,
    )
    const remoteIdentity = await this.revisionService.currentIdentity(metadataUri)
    if (!remoteIdentity || remoteIdentity.revision !== preview.revision) {
      throw new Error(`${providerLabel} changed during the merge check.`)
    }
    return { preview, remoteIdentity }
  }
}
