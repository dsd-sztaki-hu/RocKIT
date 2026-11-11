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
import URI from '@theia/core/lib/common/uri'
import { inject, injectable } from '@theia/core/shared/inversify'
import { WorkspaceService } from '@theia/workspace/lib/browser'
import { DataSourceService } from 'data-sources/lib/browser'
import { GOOGLE_DRIVE_FILE_SYSTEM_SCHEME } from '../common/google-drive-oauth-protocol'
import { GoogleDriveAuthService } from './google-drive-auth-service'
import {
  GoogleDriveConnectionStatusService,
  GoogleDriveConnectionViewState,
} from './google-drive-connection-status-service'
import { GoogleDriveFileSystemProvider } from './google-drive-file-system-provider'
import { GoogleDriveRemoteChangeMonitor } from './google-drive-remote-change-monitor'

const GOOGLE_DRIVE_STATUS_BAR_ID = 'data-sources.google-drive-status'
const CONNECTION_CHECK_INTERVAL_MS = 60_000

export const ReconnectGoogleDriveCommand: Command = {
  id: 'data-sources.google-drive.reconnect',
  label: nls.localize(
    'rockit/remoteStorage/googleDriveReconnectAction',
    'Reconnect Google Drive',
  ),
}

export const RefreshGoogleDriveCommand: Command = {
  id: 'data-sources.google-drive.refresh',
  label: nls.localize(
    'rockit/remoteStorage/googleDriveRefreshAction',
    'Refresh Google Drive Now',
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

  @inject(DataSourceService)
  protected readonly dataSourceService: DataSourceService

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
  protected activeRefresh: Promise<void> | undefined
  protected lastCheckedAt: number | undefined
  protected manualRefreshInProgress = false

  onStart(): void {
    void this.startMonitoring()
  }

  protected async startMonitoring(): Promise<void> {
    await Promise.all([this.workspaceService.ready, this.dataSourceService.ready])
    this.toDispose.push(
      this.workspaceService.onWorkspaceChanged(() => void this.refresh()),
    )
    this.toDispose.push(
      this.workspaceService.onWorkspaceLocationChanged(() => void this.refresh()),
    )
    this.toDispose.push(this.dataSourceService.onDidChange(() => void this.refresh()))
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
      isEnabled: () => Boolean(this.googleDriveTarget()),
      isVisible: () => Boolean(this.googleDriveTarget()),
    })
    commands.registerCommand(RefreshGoogleDriveCommand, {
      execute: () => this.refresh(true),
      isEnabled: () => Boolean(this.googleDriveTarget()),
      isVisible: () => Boolean(this.googleDriveTarget()),
    })
  }

  protected refresh(showChecking = false): Promise<void> {
    if (this.activeRefresh) {
      return this.activeRefresh
    }
    const refresh = this.doRefresh(showChecking)
    this.activeRefresh = refresh
    const clear = () => {
      if (this.activeRefresh === refresh) {
        this.activeRefresh = undefined
      }
    }
    void refresh.then(clear, clear)
    return refresh
  }

  protected async doRefresh(showChecking: boolean): Promise<void> {
    const workspace = this.googleDriveWorkspace()
    const roots = this.monitoredGoogleDriveRoots()
    this.googleDriveFileSystem.retainWorkspaceSnapshots(roots)
    if (roots.length === 0) {
      this.lastCheckedAt = undefined
      this.remoteChangeMonitor.clear()
      await this.statusBar.removeElement(GOOGLE_DRIVE_STATUS_BAR_ID)
      return
    }
    if (!workspace) {
      this.remoteChangeMonitor.clear()
    }
    const status = await this.connectionStatus.check(roots[0].toString(), showChecking)
    if (status.state !== 'connected') {
      await this.render(status)
      return
    }

    if (showChecking) {
      this.manualRefreshInProgress = true
      await this.render(status)
    }

    try {
      const treeRefreshes = Promise.all(
        roots.map(async (root) => {
          try {
            await this.googleDriveFileSystem.refreshWorkspace(root)
            return true
          } catch (error) {
            console.warn(`Could not refresh Google Drive tree ${root.toString()}:`, error)
            return false
          }
        }),
      )
      if (workspace) {
        // A remote-change decision can remain open while the user reviews local
        // edits. Do not keep the status-bar refresh locked behind that dialog.
        void this.remoteChangeMonitor
          .check(workspace.resource, showChecking)
          .catch((error) =>
            console.warn('Could not check Google Drive metadata revision:', error),
          )
      }
      const treeResults = await treeRefreshes
      if (treeResults.every(Boolean)) {
        this.lastCheckedAt = Date.now()
      }
    } finally {
      this.manualRefreshInProgress = false
      await this.render(this.connectionStatus.current)
    }
  }

  protected async reconnect(): Promise<void> {
    const target = this.googleDriveTarget()
    if (!target) {
      return
    }
    try {
      await this.authService.connect(true)
      const status = await this.connectionStatus.check(target.resource.toString())
      if (status.state !== 'connected') {
        throw new Error(status.message || status.state)
      }
      this.messageService.info(
        nls.localize(
          'rockit/remoteStorage/googleDriveReconnected',
          'Google Drive is connected again.',
        ),
      )
    } catch (error) {
      this.connectionStatus.markError(error)
      const detail = error instanceof Error ? ` ${error.message}` : ''
      this.messageService.error(
        nls.localize(
          'rockit/remoteStorage/googleDriveReconnectFailed',
          'Could not reconnect Google Drive.{0}',
          detail,
        ),
      )
    }
  }

  protected async render(status: GoogleDriveConnectionViewState): Promise<void> {
    const target = this.googleDriveTarget()
    if (!target) {
      await this.statusBar.removeElement(GOOGLE_DRIVE_STATUS_BAR_ID)
      return
    }

    const entry = this.statusEntry(status, target.name)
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
        'rockit/remoteStorage/googleDriveWorkspaceStatus',
        'Google Drive workspace status',
      ),
    }

    if (status.state === 'connected') {
      if (this.manualRefreshInProgress) {
        const label = nls.localize(
          'rockit/remoteStorage/googleDriveStatusRefreshing',
          'Google Drive: refreshing…',
        )
        return {
          ...common,
          text: `$(sync~spin) ${label}`,
          tooltip: nls.localize(
            'rockit/remoteStorage/googleDriveStatusRefreshingTooltip',
            'Checking “{0}” for new Google Drive changes.',
            workspaceName,
          ),
          accessibilityInformation: { label, role: 'status' },
        }
      }
      const label = nls.localize(
        'rockit/remoteStorage/googleDriveStatusConnected',
        'Google Drive: {0}',
        workspaceName,
      )
      const checkedLabel = this.lastCheckedAt
        ? nls.localize(
            'rockit/remoteStorage/googleDriveStatusCheckedAt',
            'checked {0}',
            new Date(this.lastCheckedAt).toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
            }),
          )
        : nls.localize(
            'rockit/remoteStorage/googleDriveStatusNotChecked',
            'not checked yet',
          )
      const refreshLabel = nls.localize(
        'rockit/remoteStorage/googleDriveRefreshShort',
        'Refresh',
      )
      const accessibleLabel = nls.localize(
        'rockit/remoteStorage/googleDriveStatusRefreshAccessible',
        '{0}. {1}. Click to refresh now.',
        label,
        checkedLabel,
      )
      return {
        ...common,
        text: `$(cloud) ${label} · ${checkedLabel} · $(refresh) ${refreshLabel}`,
        tooltip: nls.localize(
          'rockit/remoteStorage/googleDriveStatusConnectedTooltip',
          'Connected to “{0}”. Last checked: {1}. Click to refresh now. Files are opened from Google Drive and supported changes are written back.',
          workspaceName,
          this.lastCheckedAt
            ? new Date(this.lastCheckedAt).toLocaleString()
            : nls.localize(
                'rockit/remoteStorage/googleDriveStatusNotChecked',
                'not checked yet',
              ),
        ),
        command: RefreshGoogleDriveCommand.id,
        accessibilityInformation: { label: accessibleLabel, role: 'button' },
      }
    }

    if (status.state === 'reconnecting') {
      const label = nls.localize(
        'rockit/remoteStorage/googleDriveStatusReconnecting',
        'Google Drive: reconnecting…',
      )
      return {
        ...common,
        text: `$(sync~spin) ${label}`,
        tooltip: nls.localize(
          'rockit/remoteStorage/googleDriveStatusReconnectingTooltip',
          'Checking the Google Drive connection for “{0}”.',
          workspaceName,
        ),
        accessibilityInformation: { label, role: 'status' },
      }
    }

    if (status.state === 'saving') {
      const label = nls.localize(
        'rockit/remoteStorage/googleDriveStatusSaving',
        'Google Drive: saving…',
      )
      return {
        ...common,
        text: `$(cloud-upload) ${label}`,
        tooltip: nls.localize(
          'rockit/remoteStorage/googleDriveStatusSavingTooltip',
          'Uploading changes from “{0}” to Google Drive.',
          workspaceName,
        ),
        accessibilityInformation: { label, role: 'status' },
      }
    }

    const isExpired = status.state === 'expired' || status.state === 'disconnected'
    const label = isExpired
      ? nls.localize(
          'rockit/remoteStorage/googleDriveStatusSignIn',
          'Google Drive: sign in required',
        )
      : nls.localize(
          'rockit/remoteStorage/googleDriveStatusProblem',
          'Google Drive: connection problem',
        )
    const baseTooltip = isExpired
      ? nls.localize(
          'rockit/remoteStorage/googleDriveStatusSignInTooltip',
          'The Google Drive connection for “{0}” has expired. Click to sign in again.',
          workspaceName,
        )
      : nls.localize(
          'rockit/remoteStorage/googleDriveStatusProblemTooltip',
          'RocKIT could not reach “{0}” in Google Drive. Click to reconnect.',
          workspaceName,
        )
    const tooltip = status.message
      ? nls.localize(
          'rockit/remoteStorage/googleDriveStatusDetail',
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
          'rockit/remoteStorage/googleDriveStatusReconnectAccessible',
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

  protected googleDriveTarget(): { resource: URI; name: string } | undefined {
    const workspace = this.googleDriveWorkspace()
    if (workspace) {
      return { resource: workspace.resource, name: workspace.name }
    }
    const resource = this.googleDriveDataSources()[0]
    return resource
      ? {
          resource,
          name:
            resource.path.name ||
            nls.localize('rockit/remoteStorage/googleDriveMenu', 'Google Drive'),
        }
      : undefined
  }

  protected googleDriveDataSources(): URI[] {
    return this.dataSourceService
      .getAll()
      .filter((resource) => resource.scheme === GOOGLE_DRIVE_FILE_SYSTEM_SCHEME)
  }

  protected monitoredGoogleDriveRoots(): URI[] {
    const workspace = this.googleDriveWorkspace()
    const roots = [
      ...(workspace ? [workspace.resource] : []),
      ...this.googleDriveDataSources(),
    ]
    const seen = new Set<string>()
    return roots.filter((root) => {
      const key = root.toString()
      if (seen.has(key)) {
        return false
      }
      seen.add(key)
      return true
    })
  }
}
