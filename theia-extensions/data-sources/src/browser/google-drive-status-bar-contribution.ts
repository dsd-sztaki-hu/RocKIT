// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { FrontendApplicationContribution } from '@theia/core/lib/browser'
import {
  StatusBar,
  StatusBarAlignment,
  StatusBarEntry,
} from '@theia/core/lib/browser/status-bar/status-bar'
import {
  Command,
  CommandContribution,
  CommandRegistry,
  Disposable,
  DisposableCollection,
  MessageService,
  nls,
} from '@theia/core/lib/common'
import { inject, injectable } from '@theia/core/shared/inversify'
import { WorkspaceService } from '@theia/workspace/lib/browser'
import { GOOGLE_DRIVE_FILE_SYSTEM_SCHEME } from '../common/google-drive-oauth-protocol'
import { GoogleDriveAuthService } from './google-drive-auth-service'
import {
  GoogleDriveConnectionStatusService,
  GoogleDriveConnectionViewState,
} from './google-drive-connection-status-service'
import { GoogleDriveRemoteChangeMonitor } from './google-drive-remote-change-monitor'
import { GoogleDriveFileSystemProvider } from './google-drive-file-system-provider'

const GOOGLE_DRIVE_STATUS_BAR_ID = 'data-sources.google-drive-status'
const CONNECTION_CHECK_INTERVAL_MS = 60_000

export const ReconnectGoogleDriveCommand: Command = {
  id: 'data-sources.google-drive.reconnect',
  label: nls.localize(
    'rockit/dataSources/googleDriveReconnectAction',
    'Reconnect Google Drive',
  ),
}

@injectable()
export class GoogleDriveStatusBarContribution
  implements FrontendApplicationContribution, CommandContribution
{
  @inject(StatusBar)
  protected readonly statusBar: StatusBar

  @inject(WorkspaceService)
  protected readonly workspaceService: WorkspaceService

  @inject(GoogleDriveConnectionStatusService)
  protected readonly connectionStatus: GoogleDriveConnectionStatusService

  @inject(GoogleDriveAuthService)
  protected readonly authService: GoogleDriveAuthService

  @inject(GoogleDriveRemoteChangeMonitor)
  protected readonly remoteChangeMonitor: GoogleDriveRemoteChangeMonitor

  @inject(GoogleDriveFileSystemProvider)
  protected readonly googleDriveFileSystem: GoogleDriveFileSystemProvider

  @inject(MessageService)
  protected readonly messageService: MessageService

  protected readonly toDispose = new DisposableCollection()

  onStart(): void {
    void this.startMonitoring()
  }

  protected async startMonitoring(): Promise<void> {
    await this.workspaceService.ready
    this.toDispose.push(
      this.workspaceService.onWorkspaceChanged(() => void this.refresh()),
    )
    this.toDispose.push(
      this.workspaceService.onWorkspaceLocationChanged(() => void this.refresh()),
    )
    this.toDispose.push(
      this.connectionStatus.onDidChange((status) => void this.render(status)),
    )
    const interval = window.setInterval(
      () => void this.refresh(),
      CONNECTION_CHECK_INTERVAL_MS,
    )
    this.toDispose.push(Disposable.create(() => window.clearInterval(interval)))
    await this.refresh()
  }

  onStop(): void {
    this.toDispose.dispose()
  }

  registerCommands(commands: CommandRegistry): void {
    commands.registerCommand(ReconnectGoogleDriveCommand, {
      execute: () => this.reconnect(),
      isEnabled: () => Boolean(this.googleDriveWorkspace()),
      isVisible: () => Boolean(this.googleDriveWorkspace()),
    })
  }

  protected async refresh(): Promise<void> {
    const workspace = this.googleDriveWorkspace()
    if (!workspace) {
      this.remoteChangeMonitor.clear()
      this.googleDriveFileSystem.clearWorkspaceSnapshots()
      await this.statusBar.removeElement(GOOGLE_DRIVE_STATUS_BAR_ID)
      return
    }
    const status = await this.connectionStatus.check(workspace.resource.toString())
    if (status.state === 'connected') {
      await Promise.all([
        this.remoteChangeMonitor.check(workspace.resource),
        this.googleDriveFileSystem
          .refreshWorkspace(workspace.resource)
          .catch((error) =>
            console.warn('Could not refresh Google Drive workspace tree:', error),
          ),
      ])
    }
  }

  protected async reconnect(): Promise<void> {
    const workspace = this.googleDriveWorkspace()
    if (!workspace) {
      return
    }
    try {
      await this.authService.connect(true)
      const status = await this.connectionStatus.check(workspace.resource.toString())
      if (status.state !== 'connected') {
        throw new Error(status.message || status.state)
      }
      this.messageService.info(
        nls.localize(
          'rockit/dataSources/googleDriveReconnected',
          'Google Drive is connected again.',
        ),
      )
    } catch (error) {
      this.connectionStatus.markError(error)
      const detail = error instanceof Error ? ` ${error.message}` : ''
      this.messageService.error(
        nls.localize(
          'rockit/dataSources/googleDriveReconnectFailed',
          'Could not reconnect Google Drive.{0}',
          detail,
        ),
      )
    }
  }

  protected async render(status: GoogleDriveConnectionViewState): Promise<void> {
    const workspace = this.googleDriveWorkspace()
    if (!workspace) {
      await this.statusBar.removeElement(GOOGLE_DRIVE_STATUS_BAR_ID)
      return
    }

    const entry = this.statusEntry(status, workspace.name)
    await this.statusBar.setElement(GOOGLE_DRIVE_STATUS_BAR_ID, entry)
  }

  protected statusEntry(
    status: GoogleDriveConnectionViewState,
    workspaceName: string,
  ): StatusBarEntry {
    const common = {
      alignment: StatusBarAlignment.LEFT,
      priority: 900,
      name: nls.localize(
        'rockit/dataSources/googleDriveWorkspaceStatus',
        'Google Drive workspace status',
      ),
    }

    if (status.state === 'connected') {
      const label = nls.localize(
        'rockit/dataSources/googleDriveStatusConnected',
        'Google Drive: {0}',
        workspaceName,
      )
      return {
        ...common,
        text: `$(cloud) ${label}`,
        tooltip: nls.localize(
          'rockit/dataSources/googleDriveStatusConnectedTooltip',
          'Connected to “{0}”. Files are opened from Google Drive and supported changes are written back.',
          workspaceName,
        ),
        accessibilityInformation: { label, role: 'status' },
      }
    }

    if (status.state === 'reconnecting') {
      const label = nls.localize(
        'rockit/dataSources/googleDriveStatusReconnecting',
        'Google Drive: reconnecting…',
      )
      return {
        ...common,
        text: `$(sync~spin) ${label}`,
        tooltip: nls.localize(
          'rockit/dataSources/googleDriveStatusReconnectingTooltip',
          'Checking the Google Drive connection for “{0}”.',
          workspaceName,
        ),
        accessibilityInformation: { label, role: 'status' },
      }
    }

    if (status.state === 'saving') {
      const label = nls.localize(
        'rockit/dataSources/googleDriveStatusSaving',
        'Google Drive: saving…',
      )
      return {
        ...common,
        text: `$(cloud-upload) ${label}`,
        tooltip: nls.localize(
          'rockit/dataSources/googleDriveStatusSavingTooltip',
          'Uploading changes from “{0}” to Google Drive.',
          workspaceName,
        ),
        accessibilityInformation: { label, role: 'status' },
      }
    }

    const isExpired = status.state === 'expired' || status.state === 'disconnected'
    const label = isExpired
      ? nls.localize(
          'rockit/dataSources/googleDriveStatusSignIn',
          'Google Drive: sign in required',
        )
      : nls.localize(
          'rockit/dataSources/googleDriveStatusProblem',
          'Google Drive: connection problem',
        )
    const baseTooltip = isExpired
      ? nls.localize(
          'rockit/dataSources/googleDriveStatusSignInTooltip',
          'The Google Drive connection for “{0}” has expired. Click to sign in again.',
          workspaceName,
        )
      : nls.localize(
          'rockit/dataSources/googleDriveStatusProblemTooltip',
          'RocKIT could not reach “{0}” in Google Drive. Click to reconnect.',
          workspaceName,
        )
    const tooltip = status.message
      ? nls.localize(
          'rockit/dataSources/googleDriveStatusDetail',
          '{0}\n\nDetails: {1}',
          baseTooltip,
          status.message,
        )
      : baseTooltip

    return {
      ...common,
      text: `${isExpired ? '$(key)' : '$(error)'} ${label}`,
      tooltip,
      command: ReconnectGoogleDriveCommand.id,
      color: 'var(--theia-statusBarItem-errorForeground)',
      backgroundColor: 'var(--theia-statusBarItem-errorBackground)',
      accessibilityInformation: {
        label: nls.localize(
          'rockit/dataSources/googleDriveStatusReconnectAccessible',
          '{0}. Click to reconnect.',
          label,
        ),
        role: 'button',
      },
    }
  }

  protected googleDriveWorkspace() {
    const workspace = this.workspaceService.workspace
    return workspace?.resource.scheme === GOOGLE_DRIVE_FILE_SYSTEM_SCHEME
      ? workspace
      : undefined
  }
}
