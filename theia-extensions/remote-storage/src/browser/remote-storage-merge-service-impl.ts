// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'
import { inject, injectable } from '@theia/core/shared/inversify'
import { FileService } from '@theia/filesystem/lib/browser/file-service'
import {
  mergeRemoteRoCrate,
  RemoteFieldResolution,
} from '../common/remote-ro-crate-merge'
import {
  RemoteMergePreview,
  RemoteStorageMergeService,
} from './remote-storage-merge-service'
import { RemoteStorageRevisionService } from './remote-storage-revision-service'
import { localMetadataRevision } from './local-metadata-revision'

/** Builds three-way previews from the mounted provider filesystem. */
@injectable()
export class RemoteStorageMergeServiceImpl implements RemoteStorageMergeService {
  @inject(FileService)
  protected readonly fileService: FileService

  @inject(RemoteStorageRevisionService)
  protected readonly revisions: RemoteStorageRevisionService

  async preview(
    metadataUri: URI,
    localContent: Uint8Array,
    baseContent: Uint8Array,
    resolutions: Readonly<Record<string, RemoteFieldResolution>> = {},
  ): Promise<RemoteMergePreview> {
    let remoteJson: string
    let revision: string
    if (metadataUri.scheme === 'file') {
      remoteJson = (await this.fileService.readFile(metadataUri)).value.toString()
      revision = await localMetadataRevision(remoteJson)
      const currentJson = (await this.fileService.readFile(metadataUri)).value.toString()
      if (revision !== await localMetadataRevision(currentJson)) {
        throw new Error('The mounted metadata changed while the preview was being built.')
      }
    } else {
      const before = await this.revisions.currentIdentity(metadataUri)
      if (!before) throw new Error('The remote metadata revision is unavailable.')
      remoteJson = (await this.fileService.readFile(metadataUri)).value.toString()
      const after = await this.revisions.currentIdentity(metadataUri)
      if (!after || before.revision !== after.revision || before.fileId !== after.fileId) {
        throw new Error('The remote metadata changed while the preview was being built.')
      }
      revision = after.revision
    }

    const merged = mergeRemoteRoCrate(
      this.parse(baseContent, 'original'),
      this.parse(localContent, 'local'),
      this.parse(remoteJson, 'remote'),
      resolutions,
    )
    if (merged.status === 'conflict') {
      return {
        status: 'conflict',
        conflict: {
          name: metadataUri.path.name,
          revision,
          conflictingPaths: merged.conflictingPaths,
        },
        revision,
        localChangeCount: merged.localChangeCount,
        remoteChangeCount: merged.remoteChangeCount,
        changes: merged.changes,
      }
    }
    return {
      status: 'merged',
      metadataJson: `${JSON.stringify(merged.value, undefined, 2)}\n`,
      revision,
      localChangeCount: merged.localChangeCount,
      remoteChangeCount: merged.remoteChangeCount,
      changes: merged.changes,
    }
  }

  protected parse(content: Uint8Array | string, source: string): unknown {
    const text = typeof content === 'string' ? content : new TextDecoder().decode(content)
    try {
      return JSON.parse(text) as unknown
    } catch (error) {
      throw new Error(
        `The ${source} RO-Crate metadata is not valid JSON: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }
}
