// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { nls } from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { inject, injectable } from '@theia/core/shared/inversify'
import { remoteStorageWriteInterruption } from '../common/remote-storage-save'
import { RemoteWorkspaceProviderRegistry } from './remote-workspace-provider-registry'

export interface RemoteStorageSaveTarget {
  providerId: string
  providerLabel: string
}

export interface RemoteSavePreparation extends RemoteStorageSaveTarget {
  resource: string
  content: string
}

export type RemoteSaveResult =
  | { status: 'written' }
  | { status: 'failed'; error: unknown }

export type RemoteSaveCompletion =
  | { status: 'written' | 'merged' | 'reloaded' }
  | { status: 'failed'; error: unknown }

export const RemoteStorageSaveCoordinator = Symbol('RemoteStorageSaveCoordinator')

export interface RemoteStorageSaveCoordinator {
  handles(resource: URI): boolean
  target(resource: URI): RemoteStorageSaveTarget | undefined
  prepareSave(resource: URI, content: string): Promise<RemoteSavePreparation>
  completeSave(resource: URI, result: RemoteSaveResult): Promise<RemoteSaveCompletion>
}

@injectable()
export class RemoteStorageSaveCoordinatorImpl implements RemoteStorageSaveCoordinator {
  @inject(RemoteWorkspaceProviderRegistry)
  protected readonly remoteProviders: RemoteWorkspaceProviderRegistry

  handles(resource: URI): boolean {
    return this.remoteProviders.isKnownScheme(resource.scheme)
  }

  target(resource: URI): RemoteStorageSaveTarget | undefined {
    const provider = this.remoteProviders.getKnown(resource.scheme)
    return provider
      ? { providerId: provider.id, providerLabel: provider.label }
      : undefined
  }

  async prepareSave(resource: URI, content: string): Promise<RemoteSavePreparation> {
    const target = this.target(resource)
    if (!target) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/saveProviderMissing',
          'No remote storage provider handles “{0}”.',
          resource.toString(),
        ),
      )
    }
    if (!this.remoteProviders.get(resource.scheme)) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/providerUnavailable',
          'The {0} remote storage provider required for “{1}” is unavailable. Install or enable it and try again.',
          target.providerLabel,
          resource.toString(),
        ),
      )
    }
    return { ...target, resource: resource.toString(), content }
  }

  async completeSave(
    resource: URI,
    result: RemoteSaveResult,
  ): Promise<RemoteSaveCompletion> {
    if (!this.handles(resource) || result.status === 'written') {
      return result
    }
    const interruption = remoteStorageWriteInterruption(result.error)
    return interruption ? { status: interruption } : result
  }
}
