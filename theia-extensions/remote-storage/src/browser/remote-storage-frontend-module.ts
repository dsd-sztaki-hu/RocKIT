// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import {
  ApplicationShell,
  bindViewContribution,
  FrontendApplicationContribution,
  WebSocketConnectionProvider,
  WidgetFactory,
} from '@theia/core/lib/browser'
import { WindowService } from '@theia/core/lib/browser/window/window-service'
import {
  CommandContribution,
  environment,
  MenuContribution,
  nls,
} from '@theia/core/lib/common'
import { ContainerModule } from '@theia/core/shared/inversify'
import { FileServiceContribution } from '@theia/filesystem/lib/browser/file-service'
import {
  WorkspaceOpenHandlerContribution,
  WorkspaceService,
} from '@theia/workspace/lib/browser/workspace-service'
import { AppStateService } from 'app-state/lib/browser/state/app-state-service'
import { RoCrateLoaderContribution } from 'app-state/lib/browser/state/ro-crate-loader'
import { bindDataSourcesPreferences } from '../common/data-sources-preferences'
import {
  GOOGLE_DRIVE_OAUTH_PATH,
  GoogleDriveOAuthClient,
  GoogleDriveOAuthServer,
} from '../common/google-drive-oauth-protocol'
import { GoogleDriveAuthService } from './google-drive-auth-service'
import { GoogleDriveConnectionStatusService } from './google-drive-connection-status-service'
import { GoogleDriveDataSourceContribution } from './google-drive-data-source-contribution'
import {
  GoogleDriveFileServiceContribution,
  GoogleDriveFileSystemProvider,
} from './google-drive-file-system-provider'
import { GoogleDriveRemoteChangeMonitor } from './google-drive-remote-change-monitor'
import { GoogleDriveRemoteReloadService } from './google-drive-remote-reload-service'
import { GoogleDriveRemoteWorkspaceProvider } from './google-drive-remote-workspace-provider'
import { GoogleDriveStatusBarContribution } from './google-drive-status-bar-contribution'
import { RemoteChangesContribution } from './remote-changes-contribution'
import { RemoteChangesReviewService } from './remote-changes-review-service'
import { RemoteChangesView } from './remote-changes-view'
import { RemoteChangesWidget } from './remote-changes-widget'
import {
  RemoteStorageSaveCoordinator,
  RemoteStorageSaveCoordinatorImpl,
} from './remote-storage-save-coordinator'
import { RemoteStorageWorkspaceService } from './remote-storage-workspace-service'
import { RemoteWorkspaceProviderRegistry } from './remote-workspace-provider-registry'

import '../../src/browser/style/google-drive-changes.css'

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
  bindDataSourcesPreferences(bind)
  bind(RemoteWorkspaceProviderRegistry)
    .toDynamicValue(() => {
      const registry = new RemoteWorkspaceProviderRegistry()
      registry.register(GoogleDriveRemoteWorkspaceProvider)
      return registry
    })
    .inSingletonScope()
  bind(RemoteStorageSaveCoordinator)
    .to(RemoteStorageSaveCoordinatorImpl)
    .inSingletonScope()
  rebind(WorkspaceService).to(RemoteStorageWorkspaceService).inSingletonScope()
  bind(RemoteStorageWorkspaceService).toService(WorkspaceService)
  bind(WorkspaceOpenHandlerContribution).toService(RemoteStorageWorkspaceService)

  bind(GoogleDriveOAuthServer)
    .toDynamicValue((context) => {
      const windowService = context.container.get<WindowService>(WindowService)
      const client: GoogleDriveOAuthClient = {
        authorizationReady: async () => {
          if (environment.electron.is()) {
            await windowService.focus()
          } else {
            window.focus()
          }
        },
      }
      return context.container
        .get(WebSocketConnectionProvider)
        .createProxy<GoogleDriveOAuthServer>(GOOGLE_DRIVE_OAUTH_PATH, client)
    })
    .inSingletonScope()
  bind(GoogleDriveConnectionStatusService).toSelf().inSingletonScope()
  bind(GoogleDriveAuthService).toSelf().inSingletonScope()
  bind(GoogleDriveFileSystemProvider).toSelf().inSingletonScope()
  bind(GoogleDriveRemoteChangeMonitor).toSelf().inSingletonScope()
  bindViewContribution(bind, RemoteChangesContribution)
  bind(RemoteChangesView).toService(RemoteChangesContribution)
  bind(RemoteChangesReviewService).toSelf().inSingletonScope()
  bind(RemoteChangesWidget).toSelf()
  bind(WidgetFactory)
    .toDynamicValue((context) => ({
      id: RemoteChangesWidget.ID,
      createWidget: () => context.container.get(RemoteChangesWidget),
    }))
    .inSingletonScope()
  bind(GoogleDriveRemoteReloadService)
    .toDynamicValue((context) => {
      const refreshEditors = (crate: Record<string, unknown>) => {
        const shell = context.container.get(ApplicationShell)
        for (const widget of shell.widgets) {
          const reloadable = widget as unknown as {
            resetDirtyStateAfterRoCrateReload?: (crate: Record<string, unknown>) => void
          }
          reloadable.resetDirtyStateAfterRoCrateReload?.(crate)
        }
      }
      return {
        reload: async (metadataJson?: string, onlyIfClean = false) => {
          const loader = context.container.get(RoCrateLoaderContribution)
          const loaded = await loader.revertToSavedRoCrate(metadataJson, onlyIfClean)
          const appState = context.container.get(AppStateService)
          if (!loaded || !appState.roCrate || appState.isROCrateInvalid) {
            throw new Error(
              nls.localize(
                'rockit/remoteStorage/googleDriveConflictReloadFailed',
                'The newer Google Drive metadata could not be loaded.',
              ),
            )
          }
          refreshEditors(appState.roCrate)
        },
        previewMerge: async (
          workspaceUri: string,
          metadataJson: string,
          expectedCrate: Record<string, unknown>,
        ) => {
          const loader = context.container.get(RoCrateLoaderContribution)
          const applied = await loader.previewMergedRoCrate(
            workspaceUri,
            metadataJson,
            expectedCrate,
          )
          const appState = context.container.get(AppStateService)
          if (!applied || !appState.roCrate) {
            throw new Error(
              nls.localize(
                'rockit/remoteStorage/googleDriveMergePreviewChanged',
                'The open crate changed during the merge. Refresh Google Drive and try again.',
              ),
            )
          }
          refreshEditors(appState.roCrate)
        },
      }
    })
    .inSingletonScope()
  bind(GoogleDriveFileServiceContribution).toSelf().inSingletonScope()
  bind(FileServiceContribution).toService(GoogleDriveFileServiceContribution)

  bind(GoogleDriveDataSourceContribution).toSelf().inSingletonScope()
  bind(CommandContribution).toService(GoogleDriveDataSourceContribution)
  bind(MenuContribution).toService(GoogleDriveDataSourceContribution)

  bind(GoogleDriveStatusBarContribution).toSelf().inSingletonScope()
  bind(FrontendApplicationContribution).toService(GoogleDriveStatusBarContribution)
  bind(CommandContribution).toService(GoogleDriveStatusBarContribution)
})
