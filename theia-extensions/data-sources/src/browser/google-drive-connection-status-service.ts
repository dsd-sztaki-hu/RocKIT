// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { Emitter, Event } from '@theia/core/lib/common'
import { inject, injectable } from '@theia/core/shared/inversify'
import {
  GOOGLE_DRIVE_AUTHORIZATION_REQUIRED_MARKER,
  GoogleDriveConnectionStatus,
  GoogleDriveOAuthServer,
} from '../common/google-drive-oauth-protocol'

const TRANSIENT_PROBE_FAILURE_THRESHOLD = 2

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
  protected failedProbeWorkspace: string | undefined
  protected consecutiveProbeFailures = 0

  get current(): GoogleDriveConnectionViewState {
    return this.status
  }

  async check(
    workspaceUri: string,
    showChecking = false,
  ): Promise<GoogleDriveConnectionViewState> {
    if (this.activeWrites > 0) {
      return this.status
    }
    const generation = ++this.checkGeneration
    const wasConnected = this.status.state === 'connected'
    if (showChecking) {
      this.setStatus({ state: 'reconnecting' })
    }

    try {
      const tokenStatus = await this.driveServer.getConnectionStatus()
      if (generation !== this.checkGeneration) {
        return this.status
      }
      if (tokenStatus.state !== 'connected') {
        if (
          tokenStatus.state === 'error' &&
          wasConnected &&
          this.recordProbeFailure(workspaceUri) <
            TRANSIENT_PROBE_FAILURE_THRESHOLD
        ) {
          const connected: GoogleDriveConnectionStatus = { state: 'connected' }
          this.setStatus(connected)
          return connected
        }
        this.resetProbeFailures()
        this.setStatus(tokenStatus)
        return tokenStatus
      }

      await this.driveServer.stat(workspaceUri)
      if (generation !== this.checkGeneration) {
        return this.status
      }
      this.resetProbeFailures()
      const connected: GoogleDriveConnectionStatus = { state: 'connected' }
      this.setStatus(connected)
      return connected
    } catch (error) {
      if (generation !== this.checkGeneration) {
        return this.status
      }
      const failures = this.recordProbeFailure(workspaceUri)
      if (wasConnected && failures < TRANSIENT_PROBE_FAILURE_THRESHOLD) {
        const connected: GoogleDriveConnectionStatus = { state: 'connected' }
        this.setStatus(connected)
        return connected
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
    this.resetProbeFailures()
    this.setStatus({ state: 'connected' })
  }

  markDisconnected(): void {
    ++this.checkGeneration
    this.activeWrites = 0
    this.writeError = undefined
    this.resetProbeFailures()
    this.setStatus({ state: 'disconnected' })
  }

  markError(error: unknown): void {
    ++this.checkGeneration
    const message = error instanceof Error ? error.message : String(error)
    if (this.isAuthorizationRequired(message)) {
      this.setStatus({
        state: 'expired',
        message: message
          .replace(`${GOOGLE_DRIVE_AUTHORIZATION_REQUIRED_MARKER}:`, '')
          .trim(),
      })
      return
    }
    this.setStatus({
      state: 'error',
      message,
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

  async runRead<T>(operation: () => Promise<T>): Promise<T> {
    const result = await operation()
    if (this.activeWrites === 0) {
      this.markConnected()
    }
    return result
  }

  protected recordProbeFailure(workspaceUri: string): number {
    if (this.failedProbeWorkspace !== workspaceUri) {
      this.failedProbeWorkspace = workspaceUri
      this.consecutiveProbeFailures = 0
    }
    return ++this.consecutiveProbeFailures
  }

  protected resetProbeFailures(): void {
    this.failedProbeWorkspace = undefined
    this.consecutiveProbeFailures = 0
  }

  protected isAuthorizationRequired(message: string): boolean {
    return (
      message.includes(GOOGLE_DRIVE_AUTHORIZATION_REQUIRED_MARKER) ||
      message.includes('appNotAuthorizedToFile')
    )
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
