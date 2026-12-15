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
  CommandService,
  DisposableCollection,
  nls,
} from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { inject, injectable } from '@theia/core/shared/inversify'
import { WorkspaceService } from '@theia/workspace/lib/browser'
import { DataSourceService } from 'data-sources/lib/browser'
import {
  RemoteStorageConnectionStatus,
  RemoteStorageOperationResponse,
  RemoteStorageProviderCommands,
  RemoteStorageProviderOperations,
  RemoteStorageProviderRegistration,
  RemoteStorageRefreshResult,
} from '../common/remote-storage-provider-protocol'
import { RemoteStorageChangeMonitor } from './remote-storage-change-monitor'
import { RemoteStorageProviderRegistry } from './remote-storage-provider-registry'
import {
  ReconnectRemoteStorageProviderCommand,
  RemoteStorageProviderActionInput,
} from './remote-storage-provider-ui-contribution'

const REMOTE_STORAGE_STATUS_BAR_ID = 'remote-storage.provider-status'

export const RefreshRemoteStorageProviderCommand: Command = {
  id: 'rockit.remoteStorage.refreshProvider',
}

interface RemoteStorageTarget {
  provider: RemoteStorageProviderRegistration
  resource: URI
  name: string
}

/** Provider-neutral connection, progress, and last-check rendering. */
@injectable()
export class RemoteStorageStatusBarContribution
  implements FrontendApplicationContribution, CommandContribution
{
  @inject(StatusBar)
  protected readonly statusBar: StatusBar

  @inject(WorkspaceService)
  protected readonly workspaceService: WorkspaceService

  @inject(DataSourceService)
  protected readonly dataSources: DataSourceService

  @inject(RemoteStorageProviderRegistry)
  protected readonly providers: RemoteStorageProviderRegistry

  @inject(CommandService)
  protected readonly commandService: CommandService

  @inject(RemoteStorageChangeMonitor)
  protected readonly changeMonitor: RemoteStorageChangeMonitor

  protected readonly toDispose = new DisposableCollection()
  protected readonly lastCheckedAt = new Map<string, number>()
  protected readonly transientStatuses = new Map<string, RemoteStorageConnectionStatus>()
  protected activeRefresh: Promise<void> | undefined
  protected refreshingProviderId: string | undefined

  onStart(): void {
    void this.startMonitoring()
  }

  protected async startMonitoring(): Promise<void> {
    await Promise.all([this.workspaceService.ready, this.dataSources.ready])
    this.toDispose.push(
      this.workspaceService.onWorkspaceChanged(() => void this.render()),
    )
    this.toDispose.push(
      this.workspaceService.onWorkspaceLocationChanged(() => void this.render()),
    )
    this.toDispose.push(this.dataSources.onDidChange(() => void this.render()))
    this.toDispose.push(this.providers.onDidChangeProviders(() => void this.render()))
    this.toDispose.push(
      this.providers.onDidReportConnectionStatus((report) => {
        this.transientStatuses.delete(report.providerId)
        void this.render()
      }),
    )
    this.toDispose.push(
      this.providers.onDidReportChanges((report) => {
        this.lastCheckedAt.set(report.providerId, report.page.checkedAt)
        void this.render()
      }),
    )
    await this.render()
  }

  onStop(): void {
    this.toDispose.dispose()
  }

  registerCommands(commands: CommandRegistry): void {
    commands.registerCommand(RefreshRemoteStorageProviderCommand, {
      execute: (input?: RemoteStorageProviderActionInput) => this.refresh(input),
      isEnabled: () => Boolean(this.target()),
      isVisible: () => Boolean(this.target()),
    })
  }

  protected refresh(input?: RemoteStorageProviderActionInput): Promise<void> {
    if (this.activeRefresh) return this.activeRefresh
    const target = input?.providerId
      ? this.targets().find(({ provider }) => provider.id === input.providerId)
      : this.target()
    if (!target) return Promise.resolve()
    const refresh = this.doRefresh(target)
    this.activeRefresh = refresh
    const clear = () => {
      if (this.activeRefresh === refresh) this.activeRefresh = undefined
    }
    void refresh.then(clear, clear)
    return refresh
  }

  protected async doRefresh(target: RemoteStorageTarget): Promise<void> {
    const providerId = target.provider.id
    this.refreshingProviderId = providerId
    await this.render()
    try {
      const uris = this.targets()
        .filter(({ provider }) => provider.id === providerId)
        .map(({ resource }) => resource.toString())
      const result = await this.commandService.executeCommand<
        RemoteStorageOperationResponse<'refresh'>
      >(RemoteStorageProviderCommands.EXECUTE, {
        providerId,
        operation: RemoteStorageProviderOperations.REFRESH,
        input: { uris },
      })
      if (!result?.ok) {
        const status: RemoteStorageConnectionStatus = {
          state:
            result?.error.code === 'authentication-expired' ||
            result?.error.code === 'authentication-required'
              ? 'expired'
              : 'error',
          error: result?.error,
          checkedAt: Date.now(),
        }
        this.transientStatuses.set(providerId, status)
        return
      }
      const value = result.value as RemoteStorageRefreshResult
      this.lastCheckedAt.set(providerId, value.checkedAt)
      this.transientStatuses.set(providerId, value.status)
      await this.changeMonitor?.revealPending()
    } finally {
      this.refreshingProviderId = undefined
      await this.render()
    }
  }

  protected async render(): Promise<void> {
    const target = this.target()
    if (!target) {
      await this.statusBar.removeElement(REMOTE_STORAGE_STATUS_BAR_ID)
      return
    }
    const status = this.transientStatuses.get(target.provider.id) ??
      this.providers.getConnectionStatus(target.provider.id) ?? { state: 'unknown' }
    await this.statusBar.setElement(
      REMOTE_STORAGE_STATUS_BAR_ID,
      this.statusEntry(target, status),
    )
  }

  protected statusEntry(
    target: RemoteStorageTarget,
    status: RemoteStorageConnectionStatus,
  ): StatusBarEntry {
    const providerName = target.provider.displayName
    const common = {
      alignment: StatusBarAlignment.LEFT,
      priority: 900,
      name: nls.localize(
        'rockit/remoteStorage/providerWorkspaceStatus',
        '{0} workspace status',
        providerName,
      ),
    }
    if (this.refreshingProviderId === target.provider.id) {
      const label = nls.localize(
        'rockit/remoteStorage/providerStatusRefreshing',
        '{0}: refreshing…',
        providerName,
      )
      return {
        ...common,
        text: `$(sync~spin) ${label}`,
        tooltip: nls.localize(
          'rockit/remoteStorage/providerStatusRefreshingTooltip',
          'Checking “{0}” for remote changes.',
          target.name,
        ),
        accessibilityInformation: { label, role: 'status' },
      }
    }
    if (status.state === 'connected') {
      const checkedAt = this.lastCheckedAt.get(target.provider.id)
      const checkedLabel = checkedAt
        ? nls.localize(
            'rockit/remoteStorage/providerStatusCheckedAt',
            'checked {0}',
            new Date(checkedAt).toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
            }),
          )
        : nls.localize('rockit/remoteStorage/providerStatusNotChecked', 'not checked yet')
      const label = `${providerName}: ${target.name}`
      return {
        ...common,
        text: `$(cloud) ${label} · ${checkedLabel} · $(refresh) ${nls.localize(
          'rockit/remoteStorage/providerRefreshShort',
          'Refresh',
        )}`,
        tooltip: nls.localize(
          'rockit/remoteStorage/providerStatusConnectedTooltip',
          'Connected to “{0}”. Last checked: {1}. Click to refresh now.',
          target.name,
          checkedAt
            ? new Date(checkedAt).toLocaleString()
            : nls.localize(
                'rockit/remoteStorage/providerStatusNotChecked',
                'not checked yet',
              ),
        ),
        command: RefreshRemoteStorageProviderCommand.id,
        accessibilityInformation: {
          label: nls.localize(
            'rockit/remoteStorage/providerStatusRefreshAccessible',
            '{0}. {1}. Click to refresh now.',
            label,
            checkedLabel,
          ),
          role: 'button',
        },
      }
    }
    if (status.state === 'connecting' || status.state === 'unknown') {
      const label = nls.localize(
        'rockit/remoteStorage/providerStatusConnecting',
        '{0}: connecting…',
        providerName,
      )
      return {
        ...common,
        text: `$(sync~spin) ${label}`,
        accessibilityInformation: { label, role: 'status' },
      }
    }
    const expired = status.state === 'expired' || status.state === 'disconnected'
    const label = expired
      ? nls.localize(
          'rockit/remoteStorage/providerStatusSignIn',
          '{0}: sign in required',
          providerName,
        )
      : nls.localize(
          'rockit/remoteStorage/providerStatusProblem',
          '{0}: connection problem',
          providerName,
        )
    const detail = status.error?.message
    const retryTooltip = detail
      ? nls.localize(
          'rockit/remoteStorage/providerStatusRetryDetail',
          'Click to retry the refresh. Details: {0}',
          detail,
        )
      : nls.localize(
          'rockit/remoteStorage/providerStatusRetry',
          'Click to retry the refresh.',
        )
    return {
      ...common,
      text: `${expired ? '$(key)' : '$(error)'} ${label}`,
      tooltip: expired
        ? detail
          ? nls.localize(
              'rockit/remoteStorage/providerStatusDetail',
              'Click to reconnect. Details: {0}',
              detail,
            )
          : nls.localize(
              'rockit/remoteStorage/providerStatusReconnect',
              'Click to reconnect.',
            )
        : retryTooltip,
      command: expired
        ? ReconnectRemoteStorageProviderCommand.id
        : RefreshRemoteStorageProviderCommand.id,
      color: 'var(--theia-statusBarItem-errorForeground)',
      backgroundColor: 'var(--theia-statusBarItem-errorBackground)',
      accessibilityInformation: { label, role: 'button' },
    }
  }

  protected target(): RemoteStorageTarget | undefined {
    return this.targets()[0]
  }

  protected targets(): RemoteStorageTarget[] {
    const workspace = this.workspaceService.workspace
    const resources = [
      ...(workspace ? [{ resource: workspace.resource, name: workspace.name }] : []),
      ...this.dataSources.getAll().map((resource) => ({
        resource,
        name: resource.path.name || resource.toString(),
      })),
    ]
    const seen = new Set<string>()
    const targets: RemoteStorageTarget[] = []
    for (const candidate of resources) {
      const provider = this.providers.getByScheme(candidate.resource.scheme)
      if (!provider) continue
      const key = `${provider.id}:${candidate.resource.toString()}`
      if (seen.has(key)) continue
      seen.add(key)
      targets.push({ provider, ...candidate })
    }
    return targets
  }
}
