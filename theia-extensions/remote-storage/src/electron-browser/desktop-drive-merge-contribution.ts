// ******************************************************************************************
// Copyright (C) 2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { FrontendApplicationContribution } from '@theia/core/lib/browser'
import {
  CommandService,
  DisposableCollection,
  nls,
  QuickInputService,
  QuickPickItem,
} from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { inject, injectable } from '@theia/core/shared/inversify'
import { FileService } from '@theia/filesystem/lib/browser/file-service'
import { WriteFileOptions } from '@theia/filesystem/lib/common/files'
import { WorkspaceService } from '@theia/workspace/lib/browser'
import { AppStateService } from 'app-state/lib/browser/state/app-state-service'
import { RoCrateLoaderContribution } from 'app-state/lib/browser/state/ro-crate-loader'
import { GoogleDriveFolderContribution } from 'data-sources/lib/electron-browser/google-drive-folder-contribution'
import { RemoteChangesReviewService } from '../browser/remote-changes-review-service'
import { localMetadataRevision } from '../browser/local-metadata-revision'
import { RemoteStorageMergeService } from '../browser/remote-storage-merge-service'
import {
  DesktopMountedMetadataSaveGuard,
  DesktopMountedMetadataSavePreparation,
} from '../browser/remote-storage-save-api'

interface NewWorkspaceFile {
  path: string
  isDirectory: false
  uri: string
}

interface NewWorkspaceFilePick extends QuickPickItem {
  file: NewWorkspaceFile
}

const SCAN_NEW_FILES_COMMAND = 'navigator.scanUnrepresentedWorkspaceFiles'
const INCLUDE_NEW_FILES_COMMAND = 'navigator.includeWorkspaceFilesForSave'

/** Applies the shared merge review to Google Drive for desktop's local files. */
@injectable()
export class DesktopDriveMergeContribution
  implements FrontendApplicationContribution, DesktopMountedMetadataSaveGuard {
  @inject(GoogleDriveFolderContribution)
  protected readonly driveFolders: GoogleDriveFolderContribution

  @inject(RoCrateLoaderContribution)
  protected readonly loader: RoCrateLoaderContribution

  @inject(AppStateService)
  protected readonly appState: AppStateService

  @inject(WorkspaceService)
  protected readonly workspaces: WorkspaceService

  @inject(FileService)
  protected readonly files: FileService

  @inject(RemoteStorageMergeService)
  protected readonly merge: RemoteStorageMergeService

  @inject(RemoteChangesReviewService)
  protected readonly reviews: RemoteChangesReviewService

  @inject(CommandService)
  protected readonly commands: CommandService

  @inject(QuickInputService)
  protected readonly quickInput: QuickInputService

  protected readonly acceptedRevisions = new Map<string, string>()
  protected readonly acceptedBases = new Map<string, string>()
  protected readonly pendingBases = new Map<string, { revision: string; json: string }>()
  protected readonly skippedFiles = new Set<string>()
  protected readonly toDispose = new DisposableCollection()

  onStart(): void {
    this.toDispose.push(this.loader.registerExternalMetadataHandler((uri, crate) =>
      this.reviewExternalChange(uri, crate)))
    this.toDispose.push(this.reviews.onDidChange((review) => {
      if (review?.providerId === 'google-drive-desktop' && review.phase === 'applied') {
        const base = this.pendingBases.get(review.metadataUri)
        if (base?.revision === review.preview.revision) {
          this.acceptedBases.set(review.metadataUri, base.json)
          this.acceptedRevisions.set(review.metadataUri, base.revision)
        }
      }
      if (!review) {
        const root = this.workspaces.tryGetRoots()?.[0]?.resource
        const snapshot = this.appState.getRoCrateSnapshotJson()
        if (root && snapshot) {
          this.acceptedBases.set(root.resolve('ro-crate-metadata.json').toString(), snapshot)
        }
      }
    }))
  }

  onStop(): void {
    this.toDispose.dispose()
  }

  protected async reviewExternalChange(
    metadataUri: URI,
    _externalCrate: Record<string, unknown>,
  ): Promise<boolean> {
    const root = this.workspaces.tryGetRoots()?.[0]?.resource
    if (!root || !await this.driveFolders.isGoogleDriveWorkspace(root)) return false
    const current = this.appState.roCrate
    const snapshot = this.appState.getRoCrateSnapshotJson()
    if (!current || !snapshot) return false

    const key = metadataUri.toString()
    const localContent = new TextEncoder().encode(JSON.stringify(current))
    const baseContent = new TextEncoder().encode(this.acceptedBases.get(key) ?? snapshot)
    const preview = await this.merge.preview(metadataUri, localContent, baseContent)
    const remoteJson = (await this.files.readFile(metadataUri)).value.toString()
    if (await localMetadataRevision(remoteJson) !== preview.revision) {
      throw new Error('The Google Drive folder changed during merge review.')
    }
    if (!preview.changes.some((change) =>
      change.source === 'remote' || change.source === 'conflict')) {
      this.acceptedRevisions.set(key, preview.revision)
      this.acceptedBases.set(key, remoteJson)
      return true
    }
    this.pendingBases.set(key, { revision: preview.revision, json: remoteJson })
    await this.reviews.showReview({
      providerId: 'google-drive-desktop',
      providerLabel: nls.localize('rockit/driveDesktop/providerLabel', 'Google Drive folder'),
      workspaceUri: root.toString(),
      metadataUri: metadataUri.toString(),
      preview,
      expectedCrate: current,
      localContent,
      baseContent,
    })
    return true
  }

  async prepareWrite(
    metadataUri: URI,
  ): Promise<DesktopMountedMetadataSavePreparation | undefined> {
    const root = this.workspaces.tryGetRoots()?.[0]?.resource
    if (!root || !metadataUri.isEqual(root.resolve('ro-crate-metadata.json')) ||
        !await this.driveFolders.isGoogleDriveWorkspace(root)) return undefined

    const review = this.reviews.current
    if (review?.metadataUri === metadataUri.toString() &&
        review.phase !== 'applied') {
      throw new Error(nls.localize(
        'rockit/driveDesktop/reviewBeforeSave',
        'Review and apply the Google Drive folder changes before saving.',
      ))
    }
    const snapshot = this.appState.getRoCrateSnapshotJson()
    let current: Awaited<ReturnType<FileService['readFile']>> | undefined
    try {
      current = await this.files.readFile(metadataUri)
    } catch (error) {
      if (snapshot || await this.files.exists(metadataUri)) throw error
      // A new RO-Crate in an empty synced folder has no merge base yet.
    }
    let options: WriteFileOptions = {}
    let observedRevision: string | undefined
    if (current) {
      const content = current.value.toString()
      const revision = await localMetadataRevision(content)
      observedRevision = revision
      const matchesSnapshot = snapshot !== undefined &&
        this.sameJson(content, snapshot)
      if (!matchesSnapshot && this.acceptedRevisions.get(metadataUri.toString()) !== revision) {
        await this.reviewExternalChange(metadataUri, JSON.parse(content) as Record<string, unknown>)
        if (this.acceptedRevisions.get(metadataUri.toString()) !== revision) {
          throw new Error(nls.localize(
            'rockit/driveDesktop/changedBeforeSave',
            'ro-crate-metadata.json changed in the Google Drive folder. Apply the review before saving.',
          ))
        }
      }
      options = { mtime: current.mtime, etag: current.etag }
    }
    const newFiles = await this.commands.executeCommand<NewWorkspaceFile[]>(
      SCAN_NEW_FILES_COMMAND,
    )
    if (!Array.isArray(newFiles)) {
      throw new Error(nls.localize(
        'rockit/driveDesktop/fileScanFailed',
        'Could not check the Google Drive folder for new files before saving.',
      ))
    }
    const rootKey = root.toString()
    const available = newFiles.filter((file) =>
      !this.skippedFiles.has(`${rootKey}\0${file.path}`))
    let updatedCrate: Record<string, unknown> | undefined
    if (available.length > 0) {
      const selected = await this.quickInput.pick<NewWorkspaceFilePick>(
        available.map((file) => ({ label: file.path, file })),
        {
          title: nls.localize(
            'rockit/driveDesktop/newFilesTitle',
            'New files in the Google Drive folder',
          ),
          placeHolder: nls.localize(
            'rockit/driveDesktop/newFilesPrompt',
            'Select files to include in the RO-Crate, or select none to leave them out.',
          ),
          canPickMany: true,
        },
      )
      if (!selected) {
        throw new Error(nls.localize(
          'rockit/driveDesktop/fileSelectionCancelled',
          'Save was canceled while reviewing new Google Drive files.',
        ))
      }
      if (selected.length > 0) {
        const included = await this.commands.executeCommand<{
          updatedMetadata: boolean
        } | undefined>(INCLUDE_NEW_FILES_COMMAND,
          selected.map((item) => item.file))
        if (!included?.updatedMetadata) {
          throw new Error(nls.localize(
            'rockit/driveDesktop/includeFilesFailed',
            'The selected Google Drive files could not be included in the RO-Crate.',
          ))
        }
        updatedCrate = this.appState.roCrate
      }
      for (const file of available) {
        this.skippedFiles.add(`${rootKey}\0${file.path}`)
      }
    }
    if (observedRevision) {
      const latest = await this.files.readFile(metadataUri)
      if (await localMetadataRevision(latest.value.toString()) !== observedRevision) {
        await this.reviewExternalChange(
          metadataUri,
          JSON.parse(latest.value.toString()) as Record<string, unknown>,
        )
        throw new Error(nls.localize(
          'rockit/driveDesktop/changedDuringFileSelection',
          'The Google Drive folder changed while reviewing new files. Apply the newer merge before saving.',
        ))
      }
      options = { mtime: latest.mtime, etag: latest.etag }
    } else if (await this.files.exists(metadataUri)) {
      throw new Error(nls.localize(
        'rockit/driveDesktop/createdDuringFileSelection',
        'RO-Crate metadata appeared in the Google Drive folder while preparing Save. Reopen the workspace before saving.',
      ))
    }
    return { options, crate: updatedCrate }
  }

  async completeWrite(metadataUri: URI, crate: Record<string, unknown>): Promise<void> {
    const root = this.workspaces.tryGetRoots()?.[0]?.resource
    if (!root || !metadataUri.isEqual(root.resolve('ro-crate-metadata.json')) ||
        !await this.driveFolders.isGoogleDriveWorkspace(root)) return
    const content = (await this.files.readFile(metadataUri)).value.toString()
    if (!this.sameJson(content, JSON.stringify(crate))) {
      throw new Error(nls.localize(
        'rockit/driveDesktop/changedDuringSave',
        'ro-crate-metadata.json changed in the Google Drive folder during Save. Review the newer version.',
      ))
    }
    this.acceptedBases.set(metadataUri.toString(), content)
    this.acceptedRevisions.set(metadataUri.toString(), await localMetadataRevision(content))
  }

  protected sameJson(left: string, right: string): boolean {
    try {
      return JSON.stringify(JSON.parse(left)) === JSON.stringify(JSON.parse(right))
    } catch {
      return false
    }
  }
}
