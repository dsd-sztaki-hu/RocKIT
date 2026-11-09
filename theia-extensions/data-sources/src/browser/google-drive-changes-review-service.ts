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
    this.request = {
      workspaceUri: options.workspaceUri,
      metadataUri: options.metadataUri,
      modifiedTime: options.modifiedTime,
      preview: options.preview,
      expectedCrate: options.expectedCrate,
      localContent: options.localContent,
      baseContent: options.baseContent,
      resolutions: {},
      phase: 'ready',
    }
    this.fireChanged()
    await this.changesView.open()
    if (options.applyImmediately && options.preview.status === 'merged') {
      await this.apply()
    }
  }

  choose(path: string, resolution: GoogleDriveFieldResolution): void {
    const request = this.request
    if (!request || request.phase !== 'ready') {
      return
    }
    request.resolutions = { ...request.resolutions, [path]: resolution }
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
}
