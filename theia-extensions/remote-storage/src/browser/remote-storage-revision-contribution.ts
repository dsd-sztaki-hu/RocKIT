// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { FrontendApplicationContribution } from '@theia/core/lib/browser'
import { DisposableCollection } from '@theia/core/lib/common'
import { inject, injectable } from '@theia/core/shared/inversify'
import { WorkspaceService } from '@theia/workspace/lib/browser'
import { RemoteStorageProviderRegistry } from './remote-storage-provider-registry'
import { RemoteStorageRevisionService } from './remote-storage-revision-service'

const METADATA_FILE = 'ro-crate-metadata.json'

/** Captures the initial metadata revision whenever a remote workspace opens. */
@injectable()
export class RemoteStorageRevisionContribution
  implements FrontendApplicationContribution
{
  @inject(WorkspaceService)
  protected readonly workspaceService: WorkspaceService

  @inject(RemoteStorageProviderRegistry)
  protected readonly providers: RemoteStorageProviderRegistry

  @inject(RemoteStorageRevisionService)
  protected readonly revisions: RemoteStorageRevisionService

  protected readonly toDispose = new DisposableCollection()
  protected observedWorkspace: string | undefined

  onStart(): void {
    void this.start()
  }

  protected async start(): Promise<void> {
    await this.workspaceService.ready
    this.toDispose.push(
      this.workspaceService.onWorkspaceChanged(() => {
        this.observedWorkspace = undefined
        void this.observeWorkspace()
      }),
    )
    this.toDispose.push(
      this.providers.onDidChangeProviders((event) => {
        if (event.type === 'registered') void this.observeWorkspace()
      }),
    )
    this.toDispose.push(
      this.providers.onDidReportConnectionStatus((report) => {
        if (report.status.state === 'connected') void this.observeWorkspace()
      }),
    )
    await this.observeWorkspace()
  }

  onStop(): void {
    this.toDispose.dispose()
  }

  protected async observeWorkspace(): Promise<void> {
    const workspace = this.workspaceService.workspace
    if (!workspace) return
    const key = workspace.resource.toString()
    if (this.observedWorkspace === key) return
    const metadata = workspace.resource.resolve(METADATA_FILE)
    const identity = await this.revisions.observeLoaded(metadata).catch(() => undefined)
    if (identity) this.observedWorkspace = key
  }
}
