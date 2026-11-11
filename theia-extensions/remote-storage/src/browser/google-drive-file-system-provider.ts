// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { Disposable, Emitter, Event, nls } from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { inject, injectable, optional } from '@theia/core/shared/inversify'
import {
  FileService,
  FileServiceContribution,
} from '@theia/filesystem/lib/browser/file-service'
import {
  createFileSystemProviderError,
  FileChange,
  FileChangeType,
  FileDeleteOptions,
  FileOverwriteOptions,
  FileSystemProvider,
  FileSystemProviderCapabilities,
  FileSystemProviderErrorCode,
  FileType,
  FileWriteOptions,
  Stat,
  WatchOptions,
} from '@theia/filesystem/lib/common/files'
import { LoadMaskService } from 'rockit-loadmask/lib/browser/loadmask-service'
import {
  GOOGLE_DRIVE_FILE_SYSTEM_SCHEME,
  GoogleDriveOAuthServer,
  GoogleDriveTreeChange,
  GoogleDriveTreeEntry,
  GoogleDriveWriteConflict,
} from '../common/google-drive-oauth-protocol'
import {
  isSameRemoteResource,
  remoteResourceIdentityKey,
} from '../common/remote-resource-identity'
import {
  REMOTE_STORAGE_SAVE_MERGED_MARKER,
  REMOTE_STORAGE_SAVE_RELOADED_MARKER,
} from '../common/remote-storage-save'
import { GoogleDriveConnectionStatusService } from './google-drive-connection-status-service'
import { GoogleDriveRemoteReloadService } from './google-drive-remote-reload-service'

export type GoogleDriveConflictResolution = 'overwrite' | 'reload' | 'cancel'

const RO_CRATE_METADATA_FILE = 'ro-crate-metadata.json'

@injectable()
export class GoogleDriveFileSystemProvider implements FileSystemProvider {
  readonly capabilities =
    FileSystemProviderCapabilities.FileReadWrite |
    FileSystemProviderCapabilities.PathCaseSensitive
  readonly onDidChangeCapabilities = Event.None
  protected readonly onDidChangeFileEmitter = new Emitter<readonly FileChange[]>()
  readonly onDidChangeFile = this.onDidChangeFileEmitter.event
  protected readonly onDidChangeTreeEmitter = new Emitter<
    readonly GoogleDriveTreeChange[]
  >()
  readonly onDidChangeTree: Event<readonly GoogleDriveTreeChange[]> =
    this.onDidChangeTreeEmitter.event
  readonly onFileWatchError = Event.None

  protected readonly treeSnapshots = new Map<string, Map<string, GoogleDriveTreeEntry>>()
  protected readonly activeTreeRefreshes = new Map<string, Promise<void>>()

  @inject(GoogleDriveOAuthServer)
  protected readonly driveServer: GoogleDriveOAuthServer

  @inject(GoogleDriveConnectionStatusService)
  protected readonly connectionStatus: GoogleDriveConnectionStatusService

  @inject(GoogleDriveRemoteReloadService)
  protected readonly remoteReloadService: GoogleDriveRemoteReloadService

  @inject(LoadMaskService)
  @optional()
  protected readonly loadMaskService?: LoadMaskService

  watch(_resource: URI, _opts: WatchOptions): Disposable {
    return Disposable.NULL
  }

  async stat(resource: URI): Promise<Stat> {
    return this.connectionStatus.runRead(async () => {
      const entry = await this.driveServer.stat(resource.toString())
      return {
        type: entry.type === 'directory' ? FileType.Directory : FileType.File,
        ctime: entry.ctime,
        mtime: entry.mtime,
        size: entry.size,
      }
    })
  }

  readdir(resource: URI): Promise<[string, FileType][]> {
    return this.connectionStatus.runRead(async () => {
      const entries = await this.driveServer.readDirectory(resource.toString())
      return entries.map((entry) => [
        entry.name,
        entry.type === 'directory' ? FileType.Directory : FileType.File,
      ])
    })
  }

  readFile(resource: URI): Promise<Uint8Array> {
    return this.connectionStatus.runRead(() =>
      this.driveServer.readFile(resource.toString()),
    )
  }

  refreshWorkspace(resource: URI): Promise<void> {
    const key = resource.toString()
    const active = this.activeTreeRefreshes.get(key)
    if (active) {
      return active
    }
    const refresh = this.doRefreshWorkspace(resource)
    this.activeTreeRefreshes.set(key, refresh)
    const clear = () => {
      if (this.activeTreeRefreshes.get(key) === refresh) {
        this.activeTreeRefreshes.delete(key)
      }
    }
    void refresh.then(clear, clear)
    return refresh
  }

  clearWorkspaceSnapshots(): void {
    this.treeSnapshots.clear()
  }

  retainWorkspaceSnapshots(resources: readonly URI[]): void {
    const retained = new Set(resources.map((resource) => resource.toString()))
    for (const key of this.treeSnapshots.keys()) {
      if (!retained.has(key)) {
        this.treeSnapshots.delete(key)
      }
    }
  }

  protected async doRefreshWorkspace(resource: URI): Promise<void> {
    const key = resource.toString()
    const previous = this.treeSnapshots.get(key)
    const { entries } = await this.connectionStatus.runRead(() =>
      this.driveServer.refreshTree(key, !previous),
    )
    if (!entries) {
      return
    }
    const next = new Map(
      entries.map((entry) => [remoteResourceIdentityKey(entry.identity), entry]),
    )
    this.treeSnapshots.set(key, next)
    if (!previous) {
      return
    }

    const fileChanges: FileChange[] = []
    const treeChanges: GoogleDriveTreeChange[] = []
    for (const [identityKey, entry] of previous) {
      const current = next.get(identityKey)
      if (!current) {
        treeChanges.push(this.treeChange('deleted', entry))
        fileChanges.push({
          resource: resource.resolve(entry.identity.path),
          type: FileChangeType.DELETED,
        })
      } else if (entry.identity.path !== current.identity.path) {
        treeChanges.push({
          type: 'moved',
          identity: current.identity,
          oldPath: entry.identity.path,
          entryType: current.type,
          revisionChanged: entry.identity.revision !== current.identity.revision,
        })
        // Theia has no move event, so keep its explorer compatible by
        // invalidating the old URI and adding the new URI.
        fileChanges.push(
          {
            resource: resource.resolve(entry.identity.path),
            type: FileChangeType.DELETED,
          },
          {
            resource: resource.resolve(current.identity.path),
            type: FileChangeType.ADDED,
          },
        )
      } else if (!this.sameTreeEntry(entry, current)) {
        treeChanges.push(this.treeChange('updated', current))
        // Metadata revisions are reviewed by GoogleDriveRemoteChangeMonitor.
        // Emitting a normal filesystem update here also makes Theia display
        // its generic "changed outside the application" prompt, competing
        // with the structured Drive merge review.
        if (!this.isRoCrateMetadata(current.identity.path)) {
          fileChanges.push({
            resource: resource.resolve(current.identity.path),
            type: FileChangeType.UPDATED,
          })
        }
      }
    }
    for (const [identityKey, entry] of next) {
      if (!previous.has(identityKey)) {
        treeChanges.push(this.treeChange('added', entry))
        fileChanges.push({
          resource: resource.resolve(entry.identity.path),
          type: FileChangeType.ADDED,
        })
      }
    }
    if (treeChanges.length > 0) {
      this.onDidChangeTreeEmitter.fire(treeChanges)
    }
    if (fileChanges.length > 0) {
      this.onDidChangeFileEmitter.fire(fileChanges)
    }
  }

  protected treeChange(
    type: 'added' | 'deleted' | 'updated',
    entry: GoogleDriveTreeEntry,
  ): GoogleDriveTreeChange {
    return {
      type,
      identity: entry.identity,
      entryType: entry.type,
    }
  }

  protected sameTreeEntry(
    left: GoogleDriveTreeEntry,
    right: GoogleDriveTreeEntry,
  ): boolean {
    if (
      !isSameRemoteResource(left.identity, right.identity) ||
      left.type !== right.type
    ) {
      return false
    }
    return left.identity.revision === right.identity.revision
  }

  protected isRoCrateMetadata(path: string): boolean {
    return path.split('/').pop() === RO_CRATE_METADATA_FILE
  }

  mkdir(resource: URI): Promise<void> {
    return this.connectionStatus.runWrite(() =>
      this.driveServer.createDirectory(resource.toString()),
    )
  }

  delete(resource: URI, _opts: FileDeleteOptions): Promise<void> {
    return this.connectionStatus.runWrite(() =>
      this.driveServer.delete(resource.toString()),
    )
  }

  async rename(from: URI, to: URI, opts: FileOverwriteOptions): Promise<void> {
    await this.connectionStatus.runWrite(() =>
      this.driveServer.rename(from.toString(), to.toString(), opts.overwrite),
    )
    this.clearWorkspaceSnapshots()
    this.onDidChangeFileEmitter.fire([
      { resource: from, type: FileChangeType.DELETED },
      { resource: to, type: FileChangeType.ADDED },
    ])
  }

  async writeFile(
    resource: URI,
    content: Uint8Array,
    _opts: FileWriteOptions,
  ): Promise<void> {
    const result = await this.connectionStatus.runWrite(() =>
      this.driveServer.writeFile(resource.toString(), content, false),
    )
    if (result.status === 'written') {
      return
    }
    if (result.status === 'merged') {
      await this.remoteReloadService.reload(result.metadataJson)
      throw createFileSystemProviderError(
        `${REMOTE_STORAGE_SAVE_MERGED_MARKER}: ${nls.localize(
          'rockit/remoteStorage/googleDriveConflictAutoMerged',
          'Local and Google Drive metadata changes were merged and loaded.',
        )}`,
        FileSystemProviderErrorCode.Unavailable,
      )
    }

    const loadMaskSuspension = this.loadMaskService?.suspend() ?? Disposable.NULL
    let resolution: GoogleDriveConflictResolution
    try {
      resolution = await this.resolveConflict(result.conflict)
    } finally {
      loadMaskSuspension.dispose()
    }
    if (resolution === 'reload') {
      await this.remoteReloadService.reload()
      throw createFileSystemProviderError(
        `${REMOTE_STORAGE_SAVE_RELOADED_MARKER}: ${nls.localize(
          'rockit/remoteStorage/googleDriveConflictReloaded',
          'The newer Google Drive version was loaded.',
        )}`,
        FileSystemProviderErrorCode.Unavailable,
      )
    }
    if (resolution === 'cancel') {
      throw createFileSystemProviderError(
        nls.localize(
          'rockit/remoteStorage/googleDriveConflictCancelled',
          'Save cancelled because the Google Drive file was changed remotely.',
        ),
        FileSystemProviderErrorCode.NoPermissions,
      )
    }
    await this.connectionStatus.runWrite(() =>
      this.driveServer.writeFile(resource.toString(), content, true),
    )
  }

  protected async resolveConflict(
    conflict: GoogleDriveWriteConflict,
  ): Promise<GoogleDriveConflictResolution> {
    const { ConfirmDialog, ConfirmSaveDialog } = await import(
      '@theia/core/lib/browser/dialogs'
    )
    if (conflict.reviewRequired) {
      await new ConfirmDialog({
        title: nls.localize(
          'rockit/remoteStorage/googleDriveChangesReviewRequiredTitle',
          'Review Google Drive changes',
        ),
        msg: nls.localize(
          'rockit/remoteStorage/googleDriveChangesReviewRequiredMessage',
          'Apply the combined preview in the Google Drive Changes panel before saving. Your local edits have not been uploaded.',
        ),
        ok: nls.localize(
          'rockit/remoteStorage/googleDriveChangesReviewRequiredAction',
          'Back to review',
        ),
      }).open()
      return 'cancel'
    }
    const changedAt = conflict.modifiedTime
      ? nls.localize(
          'rockit/remoteStorage/googleDriveConflictChangedAt',
          ' Remote modification time: {0}.',
          new Date(conflict.modifiedTime).toLocaleString(),
        )
      : ''
    const conflictingPaths = conflict.conflictingPaths?.length
      ? nls.localize(
          'rockit/remoteStorage/googleDriveConflictPaths',
          ' Conflicting JSON fields: {0}.',
          conflict.conflictingPaths.slice(0, 5).join(', '),
        )
      : ''
    if (conflict.invalidJsonSource === 'remote') {
      const detail = conflict.invalidJsonMessage
        ? nls.localize(
            'rockit/remoteStorage/googleDriveInvalidJsonDetail',
            ' Details: {0}',
            conflict.invalidJsonMessage,
          )
        : ''
      const overwrite = await new ConfirmDialog({
        title: nls.localize(
          'rockit/remoteStorage/googleDriveInvalidJsonTitle',
          'Invalid Google Drive metadata',
        ),
        msg: nls.localize(
          'rockit/remoteStorage/googleDriveInvalidJsonMessage',
          '“{0}” in Google Drive is not valid JSON, so RocKIT cannot merge or reload it.{1} Overwrite it with the valid local metadata?',
          conflict.name,
          detail,
        ),
        ok: nls.localize(
          'rockit/remoteStorage/googleDriveInvalidJsonOverwrite',
          'Overwrite Drive file',
        ),
        cancel: nls.localize('rockit/common/cancel', 'Cancel'),
      }).open()
      return overwrite ? 'overwrite' : 'cancel'
    }
    const result = await new ConfirmSaveDialog({
      title: nls.localize(
        'rockit/remoteStorage/googleDriveConflictTitle',
        'Google Drive file changed',
      ),
      msg: conflict.previewOutdated
        ? nls.localize(
            'rockit/remoteStorage/googleDriveMergePreviewOutdated',
            '“{0}” changed again after you reviewed the merge. Cancel and refresh to review the new Drive version before saving.',
            conflict.name,
          )
        : nls.localize(
            'rockit/remoteStorage/googleDriveConflictMessage',
            '“{0}” changed in Google Drive after RocKIT opened it. Choose which version to keep.{1}{2}',
            conflict.name,
            changedAt,
            conflictingPaths,
          ),
      save: nls.localize(
        'rockit/remoteStorage/googleDriveConflictOverwrite',
        'Overwrite remote file',
      ),
      dontSave: nls.localize(
        'rockit/remoteStorage/googleDriveConflictReload',
        'Reload from Google Drive',
      ),
      cancel: nls.localize('rockit/common/cancel', 'Cancel'),
    }).open()
    return result === true ? 'overwrite' : result === false ? 'reload' : 'cancel'
  }
}

@injectable()
export class GoogleDriveFileServiceContribution implements FileServiceContribution {
  @inject(GoogleDriveFileSystemProvider)
  protected readonly provider: GoogleDriveFileSystemProvider

  registerFileSystemProviders(service: FileService): void {
    service.registerProvider(GOOGLE_DRIVE_FILE_SYSTEM_SCHEME, this.provider)
  }
}
