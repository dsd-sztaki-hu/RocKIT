// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { Disposable, Emitter, Event, nls } from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { inject, injectable } from '@theia/core/shared/inversify'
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
import {
  GOOGLE_DRIVE_FILE_SYSTEM_SCHEME,
  GOOGLE_DRIVE_REMOTE_RELOADED_MARKER,
  GoogleDriveOAuthServer,
  GoogleDriveTreeEntry,
  GoogleDriveWriteConflict,
} from '../common/google-drive-oauth-protocol'
import { GoogleDriveConnectionStatusService } from './google-drive-connection-status-service'
import {
  GoogleDriveRemoteReloadService,
} from './google-drive-remote-reload-service'

export type GoogleDriveConflictResolution = 'overwrite' | 'reload' | 'cancel'

@injectable()
export class GoogleDriveFileSystemProvider implements FileSystemProvider {
  readonly capabilities =
    FileSystemProviderCapabilities.FileReadWrite |
    FileSystemProviderCapabilities.PathCaseSensitive
  readonly onDidChangeCapabilities = Event.None
  protected readonly onDidChangeFileEmitter =
    new Emitter<readonly FileChange[]>()
  readonly onDidChangeFile = this.onDidChangeFileEmitter.event
  readonly onFileWatchError = Event.None

  protected readonly treeSnapshots = new Map<
    string,
    Map<string, GoogleDriveTreeEntry>
  >()
  protected readonly activeTreeRefreshes = new Map<string, Promise<void>>()

  @inject(GoogleDriveOAuthServer)
  protected readonly driveServer: GoogleDriveOAuthServer

  @inject(GoogleDriveConnectionStatusService)
  protected readonly connectionStatus: GoogleDriveConnectionStatusService

  @inject(GoogleDriveRemoteReloadService)
  protected readonly remoteReloadService: GoogleDriveRemoteReloadService

  watch(_resource: URI, _opts: WatchOptions): Disposable {
    return Disposable.NULL
  }

  async stat(resource: URI): Promise<Stat> {
    const entry = await this.driveServer.stat(resource.toString())
    return {
      type: entry.type === 'directory' ? FileType.Directory : FileType.File,
      ctime: entry.ctime,
      mtime: entry.mtime,
      size: entry.size,
    }
  }

  async readdir(resource: URI): Promise<[string, FileType][]> {
    const entries = await this.driveServer.readDirectory(resource.toString())
    return entries.map((entry) => [
      entry.name,
      entry.type === 'directory' ? FileType.Directory : FileType.File,
    ])
  }

  readFile(resource: URI): Promise<Uint8Array> {
    return this.driveServer.readFile(resource.toString())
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

  protected async doRefreshWorkspace(resource: URI): Promise<void> {
    const key = resource.toString()
    const entries = await this.driveServer.scanTree(key)
    const next = new Map(entries.map((entry) => [entry.path, entry]))
    const previous = this.treeSnapshots.get(key)
    this.treeSnapshots.set(key, next)
    if (!previous) {
      return
    }

    const changes: FileChange[] = []
    for (const [path, entry] of previous) {
      const current = next.get(path)
      if (!current) {
        changes.push({ resource: resource.resolve(path), type: FileChangeType.DELETED })
      } else if (!this.sameTreeEntry(entry, current)) {
        changes.push({ resource: resource.resolve(path), type: FileChangeType.UPDATED })
      }
    }
    for (const path of next.keys()) {
      if (!previous.has(path)) {
        changes.push({ resource: resource.resolve(path), type: FileChangeType.ADDED })
      }
    }
    if (changes.length > 0) {
      this.onDidChangeFileEmitter.fire(changes)
    }
  }

  protected sameTreeEntry(
    left: GoogleDriveTreeEntry,
    right: GoogleDriveTreeEntry,
  ): boolean {
    return (
      left.type === right.type &&
      left.size === right.size &&
      left.mtime === right.mtime &&
      left.ctime === right.ctime
    )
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

  async rename(
    from: URI,
    to: URI,
    opts: FileOverwriteOptions,
  ): Promise<void> {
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

    const resolution = await this.resolveConflict(result.conflict)
    if (resolution === 'reload') {
      await this.remoteReloadService.reload()
      throw createFileSystemProviderError(
        `${GOOGLE_DRIVE_REMOTE_RELOADED_MARKER}: ${nls.localize(
          'rockit/dataSources/googleDriveConflictReloaded',
          'The newer Google Drive version was loaded.',
        )}`,
        FileSystemProviderErrorCode.Unavailable,
      )
    }
    if (resolution === 'cancel') {
      throw createFileSystemProviderError(
        nls.localize(
          'rockit/dataSources/googleDriveConflictCancelled',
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
    const { ConfirmSaveDialog } = await import('@theia/core/lib/browser/dialogs')
    const changedAt = conflict.modifiedTime
      ? nls.localize(
          'rockit/dataSources/googleDriveConflictChangedAt',
          ' Remote modification time: {0}.',
          new Date(conflict.modifiedTime).toLocaleString(),
        )
      : ''
    const result = await new ConfirmSaveDialog({
      title: nls.localize(
        'rockit/dataSources/googleDriveConflictTitle',
        'Google Drive file changed',
      ),
      msg: nls.localize(
        'rockit/dataSources/googleDriveConflictMessage',
        '“{0}” changed in Google Drive after RocKIT opened it. Choose which version to keep.{1}',
        conflict.name,
        changedAt,
      ),
      save: nls.localize(
        'rockit/dataSources/googleDriveConflictOverwrite',
        'Overwrite remote file',
      ),
      dontSave: nls.localize(
        'rockit/dataSources/googleDriveConflictReload',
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
