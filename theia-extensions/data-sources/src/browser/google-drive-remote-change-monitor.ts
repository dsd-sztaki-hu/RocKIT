// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { MessageService, nls } from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { inject, injectable } from '@theia/core/shared/inversify'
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
    if (revision === this.lastPromptedRevision) {
      return
    }
    this.lastPromptedRevision = revision

    const reload = nls.localize(
      'rockit/dataSources/googleDriveRemoteChangeReload',
      'Reload now',
    )
    const later = nls.localize(
      'rockit/dataSources/googleDriveRemoteChangeLater',
      'Later',
    )
    const choice = await this.messageService.warn(
      nls.localize(
        'rockit/dataSources/googleDriveRemoteChangeDetected',
        'ro-crate-metadata.json changed in Google Drive. Reload the remote version? Unsaved local metadata changes will be discarded.',
      ),
      reload,
      later,
    )
    if (choice !== reload) {
      return
    }

    try {
      await this.remoteReloadService.reload()
      this.lastPromptedRevision = undefined
      await this.messageService.info(
        nls.localize(
          'rockit/dataSources/googleDriveRemoteChangeReloaded',
          'Reloaded the newer Google Drive metadata.',
        ),
        { timeout: 4000 },
      )
    } catch (error) {
      const detail = error instanceof Error ? ` ${error.message}` : ''
      await this.messageService.error(
        nls.localize(
          'rockit/dataSources/googleDriveRemoteChangeReloadFailed',
          'Could not reload the newer Google Drive metadata.{0}',
          detail,
        ),
      )
    }
  }
}
