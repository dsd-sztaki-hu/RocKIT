// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { MaybePromise, nls } from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { inject, injectable } from '@theia/core/shared/inversify'
import {
  WorkspaceInput,
  WorkspaceService,
} from '@theia/workspace/lib/browser/workspace-service'
import { RemoteWorkspaceProviderRegistry } from './remote-workspace-provider-registry'

/**
 * Lets Theia keep registered remote folders as workspaces instead of converting
 * their URIs to local file paths while opening or restoring them.
 */
@injectable()
export class RemoteStorageWorkspaceService extends WorkspaceService {
  @inject(RemoteWorkspaceProviderRegistry)
  protected readonly remoteProviders: RemoteWorkspaceProviderRegistry

  override canHandle(uri: URI): boolean {
    return this.remoteProviders.isKnownScheme(uri.scheme) || super.canHandle(uri)
  }

  override async openWorkspace(uri: URI, options?: WorkspaceInput): Promise<void> {
    const knownProvider = this.remoteProviders.getKnown(uri.scheme)
    if (knownProvider && !this.remoteProviders.get(uri.scheme)) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/providerUnavailable',
          'The {0} remote storage provider required for “{1}” is unavailable. Install or enable it and try again.',
          knownProvider.label,
          uri.toString(),
        ),
      )
    }
    if (knownProvider && this._ready.state === 'unresolved') {
      const stat = await this.toFileStat(uri)
      if (!stat?.isDirectory) {
        throw new Error(
          nls.localize(
            'rockit/remoteStorage/invalidWorkspace',
            'Invalid {0} workspace folder.',
            knownProvider.label,
          ),
        )
      }
      await this.setWorkspace(stat)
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
