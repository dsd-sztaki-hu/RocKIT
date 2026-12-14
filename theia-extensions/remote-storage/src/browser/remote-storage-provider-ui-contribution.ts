// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import {
  CommonMenus,
  ConfirmDialog,
  FrontendApplicationContribution,
} from '@theia/core/lib/browser'
import {
  Command,
  CommandContribution,
  CommandRegistry,
  CommandService,
  DisposableCollection,
  MenuContribution,
  MenuModelRegistry,
  MessageService,
  nls,
} from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { inject, injectable } from '@theia/core/shared/inversify'
import { WorkspaceService } from '@theia/workspace/lib/browser'
import { AppStateService } from 'app-state/lib/browser/state/app-state-service'
import { DataSourceService, DataSourceTypeRegistry } from 'data-sources/lib/browser'
import { LoadMaskService } from 'rockit-loadmask/lib/browser/loadmask-service'
import {
  RemoteStorageOperationInput,
  RemoteStorageOperationOutput,
  RemoteStorageOperationResponse,
  RemoteStorageProviderCapabilities,
  RemoteStorageProviderCommands,
  RemoteStorageProviderOperation,
  RemoteStorageProviderOperations,
  RemoteStorageProviderRegistration,
  RemoteStorageRoot,
} from '../common/remote-storage-provider-protocol'
import { RemoteStorageProviderRegistry } from './remote-storage-provider-registry'
import { RemoteWorkspaceProviderRegistry } from './remote-workspace-provider-registry'

export const OpenRemoteStorageRootCommand: Command = {
  id: 'rockit.remoteStorage.openProviderRoot',
}

export const DisconnectRemoteStorageProviderCommand: Command = {
  id: 'rockit.remoteStorage.disconnectProvider',
}

export const ReconnectRemoteStorageProviderCommand: Command = {
  id: 'rockit.remoteStorage.reconnectProvider',
}

export const OpenFromRemoteMenu = ['rockit.remoteStorage.openFromRemote']

export interface OpenRemoteStorageRootInput {
  providerId: string
  purpose: 'workspace' | 'data-source'
  forceAccountSelection?: boolean
}

export interface RemoteStorageProviderActionInput {
  providerId: string
}

/** Generic UI orchestration around provider-owned authentication and root selection. */
@injectable()
export class RemoteStorageProviderUiContribution
  implements FrontendApplicationContribution, CommandContribution, MenuContribution
{
  @inject(RemoteStorageProviderRegistry)
  protected readonly providers: RemoteStorageProviderRegistry

  @inject(RemoteWorkspaceProviderRegistry)
  protected readonly workspaceProviders: RemoteWorkspaceProviderRegistry

  @inject(CommandService)
  protected readonly commandService: CommandService

  @inject(DataSourceService)
  protected readonly dataSources: DataSourceService

  @inject(DataSourceTypeRegistry)
  protected readonly dataSourceTypes: DataSourceTypeRegistry

  @inject(WorkspaceService)
  protected readonly workspaceService: WorkspaceService

  @inject(AppStateService)
  protected readonly appState: AppStateService

  @inject(LoadMaskService)
  protected readonly loadMask: LoadMaskService

  @inject(MessageService)
  protected readonly messages: MessageService

  protected readonly toDispose = new DisposableCollection()
  protected readonly providerUi = new Map<string, DisposableCollection>()

  onStart(): void {
    for (const provider of this.providers.list()) this.registerProviderUi(provider)
    this.toDispose.push(
      this.providers.onDidChangeProviders((event) => {
        if (event.type === 'registered') this.registerProviderUi(event.provider)
        else this.unregisterProviderUi(event.provider.id)
      }),
    )
  }

  onStop(): void {
    this.toDispose.dispose()
    for (const providerId of [...this.providerUi.keys()]) {
      this.unregisterProviderUi(providerId)
    }
  }

  registerCommands(commands: CommandRegistry): void {
    commands.registerCommand(OpenRemoteStorageRootCommand, {
      execute: (input: OpenRemoteStorageRootInput) => this.openRoot(input),
    })
    commands.registerCommand(DisconnectRemoteStorageProviderCommand, {
      execute: (input: RemoteStorageProviderActionInput) =>
        this.disconnectProvider(input),
    })
    commands.registerCommand(ReconnectRemoteStorageProviderCommand, {
      execute: (input: RemoteStorageProviderActionInput) => this.reconnectProvider(input),
    })
  }

  registerMenus(menus: MenuModelRegistry): void {
    menus.registerSubmenu(
      OpenFromRemoteMenu,
      nls.localize('rockit/remoteStorage/openFromRemoteMenu', 'Open from Remote'),
    )
    menus.linkCompoundMenuNode({
      newParentPath: CommonMenus.FILE_OPEN,
      submenuPath: OpenFromRemoteMenu,
      order: 'a30',
    })
  }

  protected registerProviderUi(provider: RemoteStorageProviderRegistration): void {
    this.unregisterProviderUi(provider.id)
    const disposables = new DisposableCollection()
    for (const scheme of provider.schemes) {
      const existing = this.workspaceProviders.get(scheme)
      if (!existing) {
        disposables.push(
          this.workspaceProviders.register({
            id: provider.id,
            label: provider.displayName,
            scheme,
          }),
        )
      }
    }
    if (
      provider.capabilities.includes(RemoteStorageProviderCapabilities.ROOT_SELECTION) &&
      !this.dataSourceTypes.get(provider.id)
    ) {
      disposables.push(
        this.dataSourceTypes.register({
          id: provider.id,
          label: `$(cloud) ${provider.displayName}`,
          description: nls.localize(
            'rockit/remoteStorage/providerDataSourceDescription',
            'Browse connected {0}',
            provider.displayName,
          ),
          order: 100,
          add: () => this.openRoot({ providerId: provider.id, purpose: 'data-source' }),
        }),
      )
    }
    this.providerUi.set(provider.id, disposables)
  }

  protected unregisterProviderUi(providerId: string): void {
    this.providerUi.get(providerId)?.dispose()
    this.providerUi.delete(providerId)
  }

  protected async openRoot(input: OpenRemoteStorageRootInput): Promise<void> {
    const provider = this.requireProvider(input?.providerId)
    if (input?.purpose !== 'workspace' && input?.purpose !== 'data-source') {
      throw new Error('A remote-storage root purpose is required.')
    }
    try {
      if (input.purpose === 'workspace' && !(await this.confirmWorkspaceSwitch())) {
        return
      }
      const status = await this.execute(
        provider.id,
        RemoteStorageProviderOperations.CONNECT,
        {
          forceAccountSelection: Boolean(input.forceAccountSelection),
        },
      )
      if (status.state !== 'connected') {
        throw new Error(status.error?.message ?? status.state)
      }
      const selected = await this.execute(
        provider.id,
        RemoteStorageProviderOperations.SELECT_ROOT,
        {
          purpose: input.purpose,
          accountId: status.account?.id,
        },
      )
      if (selected.cancelled) return
      this.validateSelectedRoot(provider, selected.root)
      await this.mountRoot(provider, selected.root, input.purpose)
    } catch (error) {
      this.showError(
        nls.localize(
          'rockit/remoteStorage/providerOpenFailed',
          'Could not open {0}.',
          provider.displayName,
        ),
        error,
      )
    }
  }

  protected async mountRoot(
    provider: RemoteStorageProviderRegistration,
    root: RemoteStorageRoot,
    purpose: 'workspace' | 'data-source',
  ): Promise<void> {
    const uri = new URI(root.uri)
    if (purpose === 'data-source') {
      await this.dataSources.add(uri)
      this.messages.info(
        nls.localize(
          'rockit/remoteStorage/providerDataSourceAdded',
          'Added {0} data source: {1}',
          provider.displayName,
          root.name,
        ),
      )
      return
    }
    const mask = this.loadMask.show({
      message: nls.localize(
        'rockit/remoteStorage/providerOpening',
        'Opening {0} folder…',
        provider.displayName,
      ),
      delay: 0,
    })
    try {
      await this.workspaceService.openWorkspace(uri, { preserveWindow: false })
    } finally {
      mask.dispose()
    }
  }

  protected async disconnectProvider(
    input?: RemoteStorageProviderActionInput,
  ): Promise<void> {
    const provider = this.requireActionProvider(input?.providerId)
    try {
      const workspace = this.workspaceService.workspace
      if (workspace && provider.schemes.includes(workspace.resource.scheme)) {
        await this.workspaceService.close()
        if (
          this.workspaceService.workspace &&
          provider.schemes.includes(this.workspaceService.workspace.resource.scheme)
        ) {
          return
        }
      }
      await this.execute(provider.id, RemoteStorageProviderOperations.DISCONNECT, {})
      this.messages.info(
        nls.localize(
          'rockit/remoteStorage/providerDisconnected',
          '{0} was disconnected from RocKIT.',
          provider.displayName,
        ),
      )
    } catch (error) {
      this.showError(
        nls.localize(
          'rockit/remoteStorage/providerDisconnectFailed',
          'Could not disconnect {0}.',
          provider.displayName,
        ),
        error,
      )
    }
  }

  protected async reconnectProvider(
    input?: RemoteStorageProviderActionInput,
  ): Promise<void> {
    const provider = this.requireActionProvider(input?.providerId)
    try {
      const status = await this.execute(
        provider.id,
        RemoteStorageProviderOperations.CONNECT,
        { forceAccountSelection: true },
      )
      if (status.state !== 'connected') {
        throw new Error(status.error?.message ?? status.state)
      }
      this.messages.info(
        nls.localize(
          'rockit/remoteStorage/providerReconnected',
          '{0} is connected again.',
          provider.displayName,
        ),
      )
    } catch (error) {
      this.showError(
        nls.localize(
          'rockit/remoteStorage/providerReconnectFailed',
          'Could not reconnect {0}.',
          provider.displayName,
        ),
        error,
      )
    }
  }

  protected async confirmWorkspaceSwitch(): Promise<boolean> {
    if (!this.workspaceService.opened) return true
    const roCrate = this.appState.roCrate
    const dirty =
      (Boolean(roCrate) && this.appState.isRoCrateDirty(roCrate)) ||
      this.appState.isIgnoreListDirty(this.appState.ignoreList)
    return Boolean(
      await new ConfirmDialog({
        title: nls.localize(
          'rockit/remoteStorage/providerSwitchTitle',
          'Switch RO-Crate?',
        ),
        msg: dirty
          ? nls.localize(
              'rockit/remoteStorage/providerSwitchUnsaved',
              'The current RO-Crate has unsaved changes. RocKIT will ask whether to save or discard them before switching. Continue?',
            )
          : nls.localize(
              'rockit/remoteStorage/providerSwitch',
              'Opening the selected remote folder will close the current RO-Crate. Continue?',
            ),
        ok: nls.localize('rockit/remoteStorage/providerSwitchAction', 'Switch'),
        cancel: nls.localize('rockit/common/cancel', 'Cancel'),
      }).open(),
    )
  }

  protected requireProvider(providerId: string): RemoteStorageProviderRegistration {
    const provider = this.providers.get(providerId)
    if (!provider)
      throw new Error(`Remote storage provider '${providerId}' is unavailable.`)
    return provider
  }

  protected requireActionProvider(
    providerId?: string,
  ): RemoteStorageProviderRegistration {
    if (providerId) return this.requireProvider(providerId)
    const workspaceScheme = this.workspaceService.workspace?.resource.scheme
    const fromWorkspace = workspaceScheme
      ? this.providers.getByScheme(workspaceScheme)
      : undefined
    if (fromWorkspace) return fromWorkspace
    for (const resource of this.dataSources.getAll()) {
      const provider = this.providers.getByScheme(resource.scheme)
      if (provider) return provider
    }
    throw new Error('No mounted remote storage provider is available.')
  }

  protected validateSelectedRoot(
    provider: RemoteStorageProviderRegistration,
    root: RemoteStorageRoot,
  ): void {
    const uri = new URI(root.uri)
    if (root.providerId !== provider.id || !provider.schemes.includes(uri.scheme)) {
      throw new Error(`The selected root is outside '${provider.displayName}'.`)
    }
  }

  protected async execute<TOperation extends RemoteStorageProviderOperation>(
    providerId: string,
    operation: TOperation,
    input: RemoteStorageOperationInput<TOperation>,
  ): Promise<RemoteStorageOperationOutput<TOperation>> {
    const result = await this.commandService.executeCommand<
      RemoteStorageOperationResponse<TOperation>
    >(RemoteStorageProviderCommands.EXECUTE, { providerId, operation, input })
    if (!result?.ok)
      throw new Error(result?.error.message ?? 'Provider operation failed.')
    return result.value as RemoteStorageOperationOutput<TOperation>
  }

  protected showError(summary: string, error: unknown): void {
    const detail = error instanceof Error ? ` ${error.message}` : ''
    this.messages.error(`${summary}${detail}`)
  }
}
