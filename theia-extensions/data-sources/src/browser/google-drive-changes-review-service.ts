// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { Emitter, Event, MessageService, nls } from '@theia/core/lib/common'
import { inject, injectable } from '@theia/core/shared/inversify'
import { AppStateService } from 'app-state/lib/browser/state/app-state-service'
import {
  GoogleDriveMergePreview,
  GoogleDriveOAuthServer,
} from '../common/google-drive-oauth-protocol'
import {
  GoogleDriveChangeEntry,
  GoogleDriveFieldResolution,
} from '../common/google-drive-json-merge'
import { GoogleDriveChangesView } from './google-drive-changes-view'
import { GoogleDriveRemoteReloadService } from './google-drive-remote-reload-service'

type MergedPreview = Extract<GoogleDriveMergePreview, { status: 'merged' }>
type ConflictMergePreview = Extract<GoogleDriveMergePreview, { status: 'conflict' }>
type ConflictPreview = ConflictMergePreview & {
  revision: string
  localChangeCount: number
  remoteChangeCount: number
  changes: GoogleDriveChangeEntry[]
}
export type GoogleDriveReviewPreview = MergedPreview | ConflictPreview

export interface GoogleDriveChangesReviewState {
  workspaceUri: string
  metadataUri: string
  modifiedTime?: string
  preview: GoogleDriveReviewPreview
  resolutions: Readonly<Record<string, GoogleDriveFieldResolution>>
  preservedResolutionCount: number
  phase: 'ready' | 'applying' | 'applied' | 'reloading' | 'error'
  error?: string
}

interface ReviewRequest extends GoogleDriveChangesReviewState {
  expectedCrate: Record<string, unknown>
  localContent: Uint8Array
  baseContent: Uint8Array
}

@injectable()
export class GoogleDriveChangesReviewService {
  @inject(GoogleDriveChangesView)
  protected readonly changesView: GoogleDriveChangesView

  @inject(GoogleDriveOAuthServer)
  protected readonly driveServer: GoogleDriveOAuthServer

  @inject(GoogleDriveRemoteReloadService)
  protected readonly remoteReloadService: GoogleDriveRemoteReloadService

  @inject(AppStateService)
  protected readonly appStateService: AppStateService

  @inject(MessageService)
  protected readonly messageService: MessageService

  protected request: ReviewRequest | undefined
  protected readonly onDidChangeEmitter = new Emitter<GoogleDriveChangesReviewState | undefined>()
  readonly onDidChange: Event<GoogleDriveChangesReviewState | undefined> =
    this.onDidChangeEmitter.event

  get current(): GoogleDriveChangesReviewState | undefined {
    if (!this.request) {
      return undefined
    }
    const {
      expectedCrate: _expectedCrate,
      localContent: _localContent,
      baseContent: _baseContent,
      ...state
    } = this.request
    return state
  }

  async showReview(options: {
    workspaceUri: string
    metadataUri: string
    modifiedTime?: string
    preview: GoogleDriveReviewPreview
    expectedCrate: Record<string, unknown>
    localContent: Uint8Array
    baseContent: Uint8Array
    applyImmediately?: boolean
  }): Promise<void> {
    const previous = this.request
    const resolutions = this.compatibleResolutions(previous, options.preview)
    this.request = {
      workspaceUri: options.workspaceUri,
      metadataUri: options.metadataUri,
      modifiedTime: options.modifiedTime,
      preview: options.preview,
      expectedCrate: options.expectedCrate,
      localContent: options.localContent,
      baseContent: options.baseContent,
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
        const unresolved = request.preview.conflict.conflictingPaths?.filter(
          (path) => !request.resolutions[path],
        ) ?? []
        if (unresolved.length > 0) {
          throw new Error(nls.localize(
            'rockit/dataSources/googleDriveChangesResolveAll',
            'Choose a local or Drive value for every conflicting field.',
          ))
        }
        const resolved = await this.driveServer.previewMetadataMerge(
          request.metadataUri,
          request.localContent,
          request.baseContent,
          request.resolutions,
        )
        if (resolved.status !== 'merged') {
          throw new Error(
            resolved.status === 'conflict' && resolved.revision !== revision
              ? nls.localize(
                  'rockit/dataSources/googleDriveChangesChangedAgain',
                  'Google Drive changed again. Refresh and review the newer changes.',
                )
              : nls.localize(
                  'rockit/dataSources/googleDriveChangesResolutionFailed',
                  'The selected conflict resolutions could not be combined.',
                ),
          )
        }
        if (resolved.revision !== revision) {
          await this.driveServer.cancelMetadataMergePreview(
            request.metadataUri,
            resolved.revision,
          )
          throw new Error(nls.localize(
            'rockit/dataSources/googleDriveChangesChangedAgain',
            'Google Drive changed again. Refresh and review the newer changes.',
          ))
        }
        metadataJson = resolved.metadataJson
        revision = resolved.revision
      } else {
        metadataJson = request.preview.metadataJson
      }
      this.validateCombinedCrate(metadataJson)
      await this.driveServer.acceptMetadataMergePreview(
        request.metadataUri,
        revision,
      )
      try {
        await this.remoteReloadService.previewMerge(
          request.workspaceUri,
          metadataJson,
          request.expectedCrate,
        )
      } catch (error) {
        await this.driveServer.cancelMetadataMergePreview(
          request.metadataUri,
          revision,
        )
        throw error
      }
      request.phase = 'applied'
      request.expectedCrate = this.appStateService.roCrate ?? request.expectedCrate
      this.fireChanged()
      await this.messageService.info(
        nls.localize(
          'rockit/dataSources/googleDriveMergePreviewReady',
          'The combined RO-Crate is shown. Review it, then save to upload it to Google Drive.',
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
      await this.driveServer.cancelMetadataMergePreview(
        request.metadataUri,
        request.preview.revision,
      )
      await this.remoteReloadService.reload()
      this.dismiss()
      await this.messageService.info(
        nls.localize(
          'rockit/dataSources/googleDriveRemoteChangeReloaded',
          'Reloaded the newer Google Drive metadata.',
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
    previous: ReviewRequest | undefined,
    preview: GoogleDriveReviewPreview,
  ): Record<string, GoogleDriveFieldResolution> {
    if (!previous || preview.status !== 'conflict') {
      return {}
    }
    const result: Record<string, GoogleDriveFieldResolution> = {}
    for (const path of preview.conflict.conflictingPaths ?? []) {
      const resolution = previous.resolutions[path]
      const before = previous.preview.changes.find((change) => change.path === path)
      const after = preview.changes.find((change) => change.path === path)
      if (!resolution || !before || !after) {
        continue
      }
      const compatible = resolution.source === 'remote'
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
      throw new Error(nls.localize(
        'rockit/dataSources/googleDriveChangesInvalidResultJson',
        'The resolved metadata is not valid JSON: {0}',
        error instanceof Error ? error.message : String(error),
      ))
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(nls.localize(
        'rockit/dataSources/googleDriveChangesInvalidResultObject',
        'The resolved metadata must be a JSON object.',
      ))
    }
    const graph = (value as Record<string, unknown>)['@graph']
    if (!Array.isArray(graph)) {
      throw new Error(nls.localize(
        'rockit/dataSources/googleDriveChangesInvalidResultGraph',
        'The resolved metadata must contain an @graph array.',
      ))
    }
    const ids = new Set<string>()
    for (const entity of graph) {
      const id = entity && typeof entity === 'object' && !Array.isArray(entity)
        ? (entity as Record<string, unknown>)['@id']
        : undefined
      if (typeof id !== 'string' || !id) {
        throw new Error(nls.localize(
          'rockit/dataSources/googleDriveChangesInvalidResultEntity',
          'Every resolved @graph entity must have a non-empty @id.',
        ))
      }
      if (ids.has(id)) {
        throw new Error(nls.localize(
          'rockit/dataSources/googleDriveChangesDuplicateResultEntity',
          'The resolved metadata contains the duplicate entity ID “{0}”.',
          id,
        ))
      }
      ids.add(id)
    }
  }
}
