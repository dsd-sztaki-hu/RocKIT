// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { MaybePromise, nls } from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { FrontendApplicationStateService } from '@theia/core/lib/browser/frontend-application-state'
import { FileStat } from '@theia/filesystem/lib/common/files'
import { inject, injectable } from '@theia/core/shared/inversify'
import {
  WorkspaceInput,
  WorkspaceService,
} from '@theia/workspace/lib/browser/workspace-service'
import { LoadMaskService } from 'rockit-loadmask/lib/browser/loadmask-service'
import { RemoteWorkspaceProviderRegistry } from './remote-workspace-provider-registry'

/**
 * Lets Theia keep registered remote folders as workspaces instead of converting
 * their URIs to local file paths while opening or restoring them.
 */
@injectable()
export class RemoteStorageWorkspaceService extends WorkspaceService {
  protected readonly remoteResolveTimeoutMs = 30_000

  @inject(RemoteWorkspaceProviderRegistry)
  protected readonly remoteProviders: RemoteWorkspaceProviderRegistry

  @inject(FrontendApplicationStateService)
  protected readonly frontendState: FrontendApplicationStateService

  @inject(LoadMaskService)
  protected readonly loadMask: LoadMaskService

  protected override async doInit(): Promise<void> {
    const requested = this.remoteProviders.workspaceUriFromHash(window.location.hash)
    if (!requested) {
      return super.doInit()
    }

    const uri = new URI(requested)
    const providerLabel = this.remoteProviders.getKnown(uri.scheme)?.label ?? uri.scheme
    const loadMask = this.loadMask.show({
      message: nls.localize(
        'rockit/remoteStorage/workspaceLoading',
        'Connecting to {0} and opening the remote folder…',
        providerLabel,
      ),
      delay: 0,
    })
    // Hosted filesystem plugins wait for workspace roots before starting. The
    // layout also needs to know this root, but publishing it as the active
    // workspace here would make RO-Crate loading await the plugin during
    // onStart, before the plugin host can reach its activation stage.
    this.deferredRoots.resolve([FileStat.dir(uri)])
    // The plugin host waits for workspace trust, which waits for ready. Keep
    // the workspace itself unset until its provider resolves, but release the
    // startup readiness gate so plugin activation can proceed.
    this._ready.resolve()
    try {
      // FileService only has a provider activation listener after the hosted
      // plugin support is constructed. Resolving earlier caches ENOPRO for
      // this scheme and prevents a later activation attempt.
      await this.frontendState.reachedState('attached_shell')
      // Keep the provider's actual error (authorization, network, missing
      // folder) for the notification instead of swallowing it in toFileStat.
      let timer: ReturnType<typeof setTimeout> | undefined
      const stat = await Promise.race([
        this.fileService.resolve(uri.normalizePath()),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error(nls.localize(
              'rockit/remoteStorage/workspaceResolveTimedOut',
              'The remote storage provider did not respond within 30 seconds.',
            ))),
            this.remoteResolveTimeoutMs,
          )
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer)
      })
      if (!stat?.isDirectory) {
        throw new Error(
          nls.localize(
            'rockit/remoteStorage/invalidWorkspace',
            'Invalid {0} workspace folder.',
            this.remoteProviders.getKnown(uri.scheme)?.label ?? uri.scheme,
          ),
        )
      }
      await this.setWorkspace(stat)
    } catch (error) {
      await this.setWorkspace(undefined)
      this.messageService.error(
        nls.localize(
          'rockit/remoteStorage/workspaceRestoreFailed',
          'Could not open the remote folder “{0}”. Details: {1}',
          requested,
          error instanceof Error ? error.message : String(error),
        ),
      )
    } finally {
      loadMask.dispose()
    }

    this.fileService.onDidFilesChange((event) => {
      if (this._workspace?.isFile && event.contains(this._workspace.resource)) {
        void this.updateWorkspace()
      }
    })
    this.fsPreferences.onPreferenceChanged((event) => {
      if (event.preferenceName === 'files.watcherExclude') {
        void this.refreshRootWatchers()
      }
    })
  }

  override canHandle(uri: URI): boolean {
    return this.remoteProviders.isKnownScheme(uri.scheme) || super.canHandle(uri)
  }

  override async openWorkspace(uri: URI, options?: WorkspaceInput): Promise<void> {
    const knownProvider = this.remoteProviders.getKnown(uri.scheme)
    if (knownProvider) {
      // Resolving the URI is what triggers VS Code's `onFileSystem:<scheme>`
      // activation event.  Do not reject an inactive hosted plugin before this
      // lookup: a newly opened Electron window has not activated workspace
      // extensions yet, even though their provider descriptor is persisted.
      const stat = await this.toFileStat(uri)
      if (!stat && !this.remoteProviders.get(uri.scheme)) {
        throw new Error(
          nls.localize(
            'rockit/remoteStorage/providerUnavailable',
            'The {0} remote storage provider required for “{1}” is unavailable. Install or enable it and try again.',
            knownProvider.label,
            uri.toString(),
          ),
        )
      }
      if (!stat?.isDirectory) {
        throw new Error(
          nls.localize(
            'rockit/remoteStorage/invalidWorkspace',
            'Invalid {0} workspace folder.',
            knownProvider.label,
          ),
        )
      }
      if (this._ready.state === 'unresolved') {
        await this.setWorkspace(stat)
      } else {
        this.openWindow(stat, options)
      }
      return
    }
    return super.openWorkspace(uri, options)
  }

  protected override getDefaultWorkspaceUri(): MaybePromise<string | undefined> {
    const remoteUri = this.remoteProviders.workspaceUriFromHash(window.location.hash)
    if (remoteUri) {
      return remoteUri
    }
    return super.getDefaultWorkspaceUri()
  }

  protected override getWorkspacePath(resource: URI): string {
    if (this.remoteProviders.isKnownScheme(resource.scheme)) {
      return resource.toString()
    }
    return super.getWorkspacePath(resource)
  }
}
