// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import {
  ApplicationShell,
  bindViewContribution,
  FrontendApplicationContribution,
  WidgetFactory,
} from '@theia/core/lib/browser'
import { CommandContribution, MenuContribution, nls } from '@theia/core/lib/common'
import { ContainerModule } from '@theia/core/shared/inversify'
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service'
import { AppStateService } from 'app-state/lib/browser/state/app-state-service'
import { RoCrateLoaderContribution } from 'app-state/lib/browser/state/ro-crate-loader'
import { bindDataSourcesPreferences } from '../common/data-sources-preferences'
import { RemoteChangesContribution } from './remote-changes-contribution'
import { RemoteChangesReviewService } from './remote-changes-review-service'
import { RemoteChangesView } from './remote-changes-view'
import { RemoteChangesWidget } from './remote-changes-widget'
import { RemoteStorageChangeMonitor } from './remote-storage-change-monitor'
import { RemoteStorageMergeService } from './remote-storage-merge-service'
import { RemoteStorageMergeServiceImpl } from './remote-storage-merge-service-impl'
import { RemoteStorageProviderCommandBridge } from './remote-storage-provider-command-bridge'
import { RemoteStorageProviderRegistry } from './remote-storage-provider-registry'
import { RemoteStorageProviderUiContribution } from './remote-storage-provider-ui-contribution'
import { RemoteStorageReloadService } from './remote-storage-reload-service'
import { RemoteStorageRevisionContribution } from './remote-storage-revision-contribution'
import { RemoteStorageRevisionService } from './remote-storage-revision-service'
import {
  RemoteStorageSaveCoordinator,
  RemoteStorageSaveCoordinatorImpl,
} from './remote-storage-save-coordinator'
import { RemoteStorageStatusBarContribution } from './remote-storage-status-bar-contribution'
import { RemoteStorageWorkspaceService } from './remote-storage-workspace-service'
import { RemoteWorkspaceProviderRegistry } from './remote-workspace-provider-registry'

import '../../src/browser/style/remote-changes.css'

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
  bindDataSourcesPreferences(bind)
  bind(RemoteStorageProviderRegistry).toSelf().inSingletonScope()
  bind(RemoteStorageProviderCommandBridge).toSelf().inSingletonScope()
  bind(CommandContribution).toService(RemoteStorageProviderCommandBridge)
  bind(RemoteStorageProviderUiContribution).toSelf().inSingletonScope()
  bind(FrontendApplicationContribution).toService(RemoteStorageProviderUiContribution)
  bind(CommandContribution).toService(RemoteStorageProviderUiContribution)
  bind(MenuContribution).toService(RemoteStorageProviderUiContribution)
  bind(RemoteStorageStatusBarContribution).toSelf().inSingletonScope()
  bind(FrontendApplicationContribution).toService(RemoteStorageStatusBarContribution)
  bind(CommandContribution).toService(RemoteStorageStatusBarContribution)
  bind(RemoteWorkspaceProviderRegistry).toSelf().inSingletonScope()
  bind(RemoteStorageSaveCoordinator)
    .to(RemoteStorageSaveCoordinatorImpl)
    .inSingletonScope()
  bind(RemoteStorageRevisionService).toSelf().inSingletonScope()
  bind(RemoteStorageRevisionContribution).toSelf().inSingletonScope()
  bind(FrontendApplicationContribution).toService(RemoteStorageRevisionContribution)
  rebind(WorkspaceService).to(RemoteStorageWorkspaceService).inSingletonScope()

  bind(RemoteStorageMergeService).to(RemoteStorageMergeServiceImpl).inSingletonScope()
  bind(RemoteStorageChangeMonitor).toSelf().inSingletonScope()
  bind(FrontendApplicationContribution).toService(RemoteStorageChangeMonitor)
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
  bind(RemoteStorageReloadService)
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
                'rockit/remoteStorage/conflictReloadFailed',
                'The newer remote metadata could not be loaded.',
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
                'rockit/remoteStorage/mergePreviewChanged',
                'The open crate changed during the merge. Refresh remote storage and try again.',
              ),
            )
          }
          refreshEditors(appState.roCrate)
        },
      }
    })
    .inSingletonScope()
})
