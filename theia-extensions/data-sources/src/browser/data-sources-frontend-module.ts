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
import { RoCrateLoaderContribution } from 'app-state/lib/browser/state/ro-crate-loader'
import { AppStateService } from 'app-state/lib/browser/state/app-state-service'
import {
  WorkspaceOpenHandlerContribution,
  WorkspaceService,
} from '@theia/workspace/lib/browser/workspace-service'
import {
  GOOGLE_DRIVE_OAUTH_PATH,
  GoogleDriveOAuthClient,
  GoogleDriveOAuthServer,
} from '../common/google-drive-oauth-protocol'
import { bindDataSourcesPreferences } from '../common/data-sources-preferences'
import { DataSourceService } from './data-source-service'
import { DataSourcesContribution } from './data-sources-contribution'
import { GoogleDriveAuthService } from './google-drive-auth-service'
import { GoogleDriveConnectionStatusService } from './google-drive-connection-status-service'
import {
  GoogleDriveFileServiceContribution,
  GoogleDriveFileSystemProvider,
} from './google-drive-file-system-provider'
import { GoogleDriveRemoteReloadService } from './google-drive-remote-reload-service'
import { GoogleDriveRemoteChangeMonitor } from './google-drive-remote-change-monitor'
import { GoogleDriveWorkspaceService } from './google-drive-workspace-service'
import { GoogleDriveStatusBarContribution } from './google-drive-status-bar-contribution'
import { GoogleDriveChangesContribution } from './google-drive-changes-contribution'
import { GoogleDriveChangesReviewService } from './google-drive-changes-review-service'
import { GoogleDriveChangesWidget } from './google-drive-changes-widget'
import { GoogleDriveChangesView } from './google-drive-changes-view'

import '../../src/browser/style/google-drive-changes.css'

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
  bindDataSourcesPreferences(bind)
  rebind(WorkspaceService).to(GoogleDriveWorkspaceService).inSingletonScope()
  bind(GoogleDriveWorkspaceService).toService(WorkspaceService)
  bind(WorkspaceOpenHandlerContribution).toService(GoogleDriveWorkspaceService)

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
  bind(DataSourceService).toSelf().inSingletonScope()
  bind(GoogleDriveConnectionStatusService).toSelf().inSingletonScope()
  bind(GoogleDriveAuthService).toSelf().inSingletonScope()
  bind(GoogleDriveFileSystemProvider).toSelf().inSingletonScope()
  bind(GoogleDriveRemoteChangeMonitor).toSelf().inSingletonScope()
  bindViewContribution(bind, GoogleDriveChangesContribution)
  bind(GoogleDriveChangesView).toService(GoogleDriveChangesContribution)
  bind(GoogleDriveChangesReviewService).toSelf().inSingletonScope()
  bind(GoogleDriveChangesWidget).toSelf()
  bind(WidgetFactory).toDynamicValue((context) => ({
    id: GoogleDriveChangesWidget.ID,
    createWidget: () => context.container.get(GoogleDriveChangesWidget),
  })).inSingletonScope()
  bind(GoogleDriveRemoteReloadService)
    .toDynamicValue((context) => {
      const refreshEditors = (crate: Record<string, unknown>) => {
        const shell = context.container.get(ApplicationShell)
        for (const widget of shell.widgets) {
          const reloadable = widget as unknown as {
            resetDirtyStateAfterRoCrateReload?: (
              crate: Record<string, unknown>,
            ) => void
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
                'rockit/dataSources/googleDriveConflictReloadFailed',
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
            throw new Error(nls.localize(
              'rockit/dataSources/googleDriveMergePreviewChanged',
              'The open crate changed during the merge. Refresh Google Drive and try again.',
            ))
          }
          refreshEditors(appState.roCrate)
        },
      }
    })
    .inSingletonScope()
  bind(GoogleDriveFileServiceContribution).toSelf().inSingletonScope()
  bind(FileServiceContribution).toService(GoogleDriveFileServiceContribution)
  bind(DataSourcesContribution).toSelf().inSingletonScope()
  bind(CommandContribution).toService(DataSourcesContribution)
  bind(MenuContribution).toService(DataSourcesContribution)
  bind(GoogleDriveStatusBarContribution).toSelf().inSingletonScope()
  bind(FrontendApplicationContribution).toService(GoogleDriveStatusBarContribution)
  bind(CommandContribution).toService(GoogleDriveStatusBarContribution)
})
