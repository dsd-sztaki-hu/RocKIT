// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { Emitter, Event, MessageService, nls } from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { inject, injectable } from '@theia/core/shared/inversify'
import { AppStateService } from 'app-state/lib/browser/state/app-state-service'
import { RemoteResourceIdentity } from '../common/remote-resource-identity'
import { RemoteChangeEntry, RemoteFieldResolution } from '../common/remote-ro-crate-merge'
import { RemoteChangesView } from './remote-changes-view'
import {
  RemoteMergePreview,
  RemoteStorageMergeService,
} from './remote-storage-merge-service'
import { RemoteStorageReloadService } from './remote-storage-reload-service'
import { RemoteStorageRevisionService } from './remote-storage-revision-service'

type MergedPreview = Extract<RemoteMergePreview, { status: 'merged' }>
type ConflictMergePreview = Extract<RemoteMergePreview, { status: 'conflict' }>
type ConflictPreview = ConflictMergePreview & {
  revision: string
  localChangeCount: number
  remoteChangeCount: number
  changes: RemoteChangeEntry[]
}
export type RemoteReviewPreview = MergedPreview | ConflictPreview

export interface RemoteChangesReviewState {
  providerId: string
  providerLabel: string
  workspaceUri: string
  metadataUri: string
  modifiedTime?: string
  preview: RemoteReviewPreview
  resolutions: Readonly<Record<string, RemoteFieldResolution>>
  preservedResolutionCount: number
  phase: 'ready' | 'applying' | 'applied' | 'reloading' | 'error'
  error?: string
}

export interface RemoteChangesReviewRequest {
  providerId: string
  providerLabel: string
  workspaceUri: string
  metadataUri: string
  modifiedTime?: string
  preview: RemoteReviewPreview
  expectedCrate: Record<string, unknown>
  localContent: Uint8Array
  baseContent: Uint8Array
  remoteIdentity?: RemoteResourceIdentity
  applyImmediately?: boolean
}

interface ActiveReviewRequest extends RemoteChangesReviewState {
  expectedCrate: Record<string, unknown>
  localContent: Uint8Array
  baseContent: Uint8Array
  remoteIdentity?: RemoteResourceIdentity
}

@injectable()
export class RemoteChangesReviewService {
  @inject(RemoteChangesView)
  protected readonly changesView: RemoteChangesView

  @inject(RemoteStorageMergeService)
  protected readonly mergeService: RemoteStorageMergeService

  @inject(RemoteStorageReloadService)
  protected readonly remoteReloadService: RemoteStorageReloadService

  @inject(AppStateService)
  protected readonly appStateService: AppStateService

  @inject(MessageService)
  protected readonly messageService: MessageService

  @inject(RemoteStorageRevisionService)
  protected readonly revisionService: RemoteStorageRevisionService

  protected request: ActiveReviewRequest | undefined
  protected readonly onDidChangeEmitter = new Emitter<
    RemoteChangesReviewState | undefined
  >()
  readonly onDidChange: Event<RemoteChangesReviewState | undefined> =
    this.onDidChangeEmitter.event

  get current(): RemoteChangesReviewState | undefined {
    if (!this.request) {
      return undefined
    }
    const {
      expectedCrate: _expectedCrate,
      localContent: _localContent,
      baseContent: _baseContent,
      remoteIdentity: _remoteIdentity,
      ...state
    } = this.request
    return state
  }

  async showReview(options: RemoteChangesReviewRequest): Promise<void> {
    const previous = this.request
    const resolutions = this.compatibleResolutions(previous, options)
    this.request = {
      providerId: options.providerId,
      providerLabel: options.providerLabel,
      workspaceUri: options.workspaceUri,
      metadataUri: options.metadataUri,
      modifiedTime: options.modifiedTime,
      preview: options.preview,
      expectedCrate: options.expectedCrate,
      localContent: options.localContent,
      baseContent: options.baseContent,
      remoteIdentity: options.remoteIdentity,
      resolutions,
      preservedResolutionCount: Object.keys(resolutions).length,
      phase: 'ready',
    }
    this.fireChanged()
    await this.changesView.open()
    if (options.applyImmediately && options.preview.status === 'merged') {
      await this.apply()
    }
  }

  choose(path: string, source: 'local' | 'remote'): void {
    const request = this.request
    if (!request || request.phase !== 'ready') {
      return
    }
    request.resolutions = { ...request.resolutions, [path]: { source } }
    request.preservedResolutionCount = 0
    request.error = undefined
    this.fireChanged()
  }

  chooseCustom(path: string, value: unknown): void {
    const request = this.request
    if (!request || request.phase !== 'ready') {
      return
    }
    request.resolutions = {
      ...request.resolutions,
      [path]: { source: 'custom', value },
    }
    request.preservedResolutionCount = 0
    request.error = undefined
    this.fireChanged()
  }

  chooseAll(source: 'local' | 'remote'): void {
    const request = this.request
    if (!request || request.phase !== 'ready' || request.preview.status !== 'conflict') {
      return
    }
    const resolutions = { ...request.resolutions }
    for (const path of request.preview.conflict.conflictingPaths ?? []) {
      resolutions[path] = { source }
    }
    request.resolutions = resolutions
    request.preservedResolutionCount = 0
    request.error = undefined
    this.fireChanged()
  }

  async apply(): Promise<void> {
    const request = this.request
    if (!request || request.phase === 'applying' || request.phase === 'reloading') {
      return
    }
    request.phase = 'applying'
    request.error = undefined
    this.fireChanged()
    try {
      let metadataJson: string
      let revision = request.preview.revision
      if (request.preview.status === 'conflict') {
        const unresolved =
          request.preview.conflict.conflictingPaths?.filter(
            (path) => !request.resolutions[path],
          ) ?? []
        if (unresolved.length > 0) {
          throw new Error(
            nls.localize(
              'rockit/remoteStorage/changesResolveAll',
              'Choose a local or {0} value for every conflicting field.',
              request.providerLabel,
            ),
          )
        }
        const resolved = await this.mergeService.preview(
          new URI(request.metadataUri),
          request.localContent,
          request.baseContent,
          request.resolutions,
        )
        if (resolved.status !== 'merged') {
          throw new Error(
            resolved.status === 'conflict' && resolved.revision !== revision
              ? nls.localize(
                  'rockit/remoteStorage/changesChangedAgain',
                  '{0} changed again. Refresh and review the newer changes.',
                  request.providerLabel,
                )
              : nls.localize(
                  'rockit/remoteStorage/changesResolutionFailed',
                  'The selected conflict resolutions could not be combined.',
                ),
          )
        }
        if (resolved.revision !== revision) {
          throw new Error(
            nls.localize(
              'rockit/remoteStorage/changesChangedAgain',
              '{0} changed again. Refresh and review the newer changes.',
              request.providerLabel,
            ),
          )
        }
        metadataJson = resolved.metadataJson
        revision = resolved.revision
      } else {
        metadataJson = request.preview.metadataJson
        if (new URI(request.metadataUri).scheme === 'file') {
          const current = await this.mergeService.preview(
            new URI(request.metadataUri),
            request.localContent,
            request.baseContent,
          )
          if (current.revision !== revision || current.status !== 'merged') {
            throw new Error(nls.localize(
              'rockit/remoteStorage/changesChangedAgain',
              '{0} changed again. Refresh and review the newer changes.',
              request.providerLabel,
            ))
          }
          metadataJson = current.metadataJson
        }
      }
      this.validateCombinedCrate(metadataJson)
      await this.remoteReloadService.previewMerge(
        request.workspaceUri,
        metadataJson,
        request.expectedCrate,
      )
      if (request.remoteIdentity) {
        await this.revisionService.acceptReviewed(
          new URI(request.metadataUri),
          request.remoteIdentity.revision,
        )
      }
      request.phase = 'applied'
      request.expectedCrate = this.appStateService.roCrate ?? request.expectedCrate
      this.fireChanged()
      await this.messageService.info(
        nls.localize(
          'rockit/remoteStorage/mergePreviewReady',
          'The combined RO-Crate is shown. Review it, then save to upload it to {0}.',
          request.providerLabel,
        ),
        { timeout: 6000 },
      )
    } catch (error) {
      request.phase = 'error'
      request.error = error instanceof Error ? error.message : String(error)
      this.fireChanged()
    }
  }

  async reload(): Promise<void> {
    const request = this.request
    if (!request || request.phase === 'applying' || request.phase === 'reloading') {
      return
    }
    request.phase = 'reloading'
    request.error = undefined
    this.fireChanged()
    try {
      await this.remoteReloadService.reload()
      if (request.remoteIdentity) {
        await this.revisionService.acceptReviewed(
          new URI(request.metadataUri),
          request.remoteIdentity.revision,
        )
      }
      this.dismiss()
      await this.messageService.info(
        nls.localize(
          'rockit/remoteStorage/remoteChangeReloaded',
          'Reloaded the newer metadata from {0}.',
          request.providerLabel,
        ),
        { timeout: 4000 },
      )
    } catch (error) {
      request.phase = 'error'
      request.error = error instanceof Error ? error.message : String(error)
      this.fireChanged()
    }
  }

  async hide(): Promise<void> {
    await this.changesView.close()
  }

  async reopen(): Promise<void> {
    if (this.request) {
      await this.changesView.open()
    }
  }

  dismiss(): void {
    this.request = undefined
    this.onDidChangeEmitter.fire(undefined)
  }

  protected fireChanged(): void {
    this.onDidChangeEmitter.fire(this.current)
  }

  protected compatibleResolutions(
    previous: ActiveReviewRequest | undefined,
    request: RemoteChangesReviewRequest,
  ): Record<string, RemoteFieldResolution> {
    const preview = request.preview
    if (!previous || preview.status !== 'conflict') {
      return {}
    }
    if (
      previous.providerId !== request.providerId ||
      previous.metadataUri !== request.metadataUri
    ) {
      return {}
    }
    const result: Record<string, RemoteFieldResolution> = {}
    for (const path of preview.conflict.conflictingPaths ?? []) {
      const resolution = previous.resolutions[path]
      const before = previous.preview.changes.find((change) => change.path === path)
      const after = preview.changes.find((change) => change.path === path)
      if (!resolution || !before || !after) {
        continue
      }
      const compatible =
        resolution.source === 'remote'
          ? this.sameJson(before.remoteValue, after.remoteValue)
          : resolution.source === 'local'
            ? this.sameJson(before.localValue, after.localValue)
            : this.sameJson(before.localValue, after.localValue) &&
              this.sameJson(before.remoteValue, after.remoteValue)
      if (compatible) {
        result[path] = resolution
      }
    }
    return result
  }

  protected sameJson(left: unknown, right: unknown): boolean {
    return JSON.stringify(left) === JSON.stringify(right)
  }

  protected validateCombinedCrate(metadataJson: string): void {
    let value: unknown
    try {
      value = JSON.parse(metadataJson) as unknown
    } catch (error) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/changesInvalidResultJson',
          'The resolved metadata is not valid JSON: {0}',
          error instanceof Error ? error.message : String(error),
        ),
      )
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/changesInvalidResultObject',
          'The resolved metadata must be a JSON object.',
        ),
      )
    }
    const graph = (value as Record<string, unknown>)['@graph']
    if (!Array.isArray(graph)) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/changesInvalidResultGraph',
          'The resolved metadata must contain an @graph array.',
        ),
      )
    }
    const ids = new Set<string>()
    for (const entity of graph) {
      const id =
        entity && typeof entity === 'object' && !Array.isArray(entity)
          ? (entity as Record<string, unknown>)['@id']
          : undefined
      if (typeof id !== 'string' || !id) {
        throw new Error(
          nls.localize(
            'rockit/remoteStorage/changesInvalidResultEntity',
            'Every resolved @graph entity must have a non-empty @id.',
          ),
        )
      }
      if (ids.has(id)) {
        throw new Error(
          nls.localize(
            'rockit/remoteStorage/changesDuplicateResultEntity',
            'The resolved metadata contains the duplicate entity ID “{0}”.',
            id,
          ),
        )
      }
      ids.add(id)
    }
  }
}
