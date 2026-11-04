// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { Emitter, Event } from '@theia/core/lib/common'
import { inject, injectable } from '@theia/core/shared/inversify'
import {
  GoogleDriveConnectionStatus,
  GoogleDriveOAuthServer,
} from '../common/google-drive-oauth-protocol'

export interface GoogleDriveConnectionViewState {
  state: GoogleDriveConnectionStatus['state'] | 'reconnecting' | 'saving'
  message?: string
}

@injectable()
export class GoogleDriveConnectionStatusService {
  @inject(GoogleDriveOAuthServer)
  protected readonly driveServer: GoogleDriveOAuthServer

  protected readonly onDidChangeEmitter =
    new Emitter<GoogleDriveConnectionViewState>()
  readonly onDidChange: Event<GoogleDriveConnectionViewState> =
    this.onDidChangeEmitter.event

  protected status: GoogleDriveConnectionViewState = { state: 'disconnected' }
  protected checkGeneration = 0
  protected activeWrites = 0
  protected writeError: unknown

  get current(): GoogleDriveConnectionViewState {
    return this.status
  }

  async check(workspaceUri: string): Promise<GoogleDriveConnectionViewState> {
    if (this.activeWrites > 0) {
      return this.status
    }
    const generation = ++this.checkGeneration
    this.setStatus({ state: 'reconnecting' })

    try {
      const tokenStatus = await this.driveServer.getConnectionStatus()
      if (generation !== this.checkGeneration) {
        return this.status
      }
      if (tokenStatus.state !== 'connected') {
        this.setStatus(tokenStatus)
        return tokenStatus
      }

      await this.driveServer.stat(workspaceUri)
      if (generation !== this.checkGeneration) {
        return this.status
      }
      const connected: GoogleDriveConnectionStatus = { state: 'connected' }
      this.setStatus(connected)
      return connected
    } catch (error) {
      if (generation !== this.checkGeneration) {
        return this.status
      }
      const failed: GoogleDriveConnectionStatus = {
        state: 'error',
        message: error instanceof Error ? error.message : String(error),
      }
      this.setStatus(failed)
      return failed
    }
  }

  markReconnecting(): void {
    ++this.checkGeneration
    this.setStatus({ state: 'reconnecting' })
  }

  markConnected(): void {
    ++this.checkGeneration
    this.setStatus({ state: 'connected' })
  }

  markDisconnected(): void {
    ++this.checkGeneration
    this.activeWrites = 0
    this.writeError = undefined
    this.setStatus({ state: 'disconnected' })
  }

  markError(error: unknown): void {
    ++this.checkGeneration
    this.setStatus({
      state: 'error',
      message: error instanceof Error ? error.message : String(error),
    })
  }

  async runWrite<T>(operation: () => Promise<T>): Promise<T> {
    if (this.activeWrites === 0) {
      this.writeError = undefined
    }
    ++this.activeWrites
    ++this.checkGeneration
    this.setStatus({ state: 'saving' })
    try {
      return await operation()
    } catch (error) {
      this.writeError = error
      throw error
    } finally {
      --this.activeWrites
      if (this.activeWrites === 0) {
        if (this.writeError !== undefined) {
          this.markError(this.writeError)
        } else {
          this.markConnected()
        }
      }
    }
  }

  protected setStatus(status: GoogleDriveConnectionViewState): void {
    if (
      this.status.state === status.state &&
      this.status.message === status.message
    ) {
      return
    }
    this.status = status
    this.onDidChangeEmitter.fire(status)
  }
}
