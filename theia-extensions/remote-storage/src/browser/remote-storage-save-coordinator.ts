// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { CommandService, nls } from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { inject, injectable } from '@theia/core/shared/inversify'
import { RemoteResourceIdentity } from '../common/remote-resource-identity'
import {
  RemoteStorageOperationResponse,
  RemoteStorageProviderCapabilities,
  RemoteStorageProviderCommands,
  RemoteStorageProviderOperations,
} from '../common/remote-storage-provider-protocol'
import { remoteStorageWriteInterruption } from '../common/remote-storage-save'
import { RemoteStorageProviderRegistry } from './remote-storage-provider-registry'
import { RemoteStorageRevisionService } from './remote-storage-revision-service'
import { RemoteWorkspaceProviderRegistry } from './remote-workspace-provider-registry'

export interface RemoteStorageSaveTarget {
  providerId: string
  providerLabel: string
}

export interface RemoteSavePreparation extends RemoteStorageSaveTarget {
  resource: string
  content: string
  transport: 'filesystem' | 'provider-operation'
  identity?: RemoteResourceIdentity
  expectedRevision?: string
}

export type RemoteSaveResult =
  | { status: 'written'; identity?: RemoteResourceIdentity }
  | { status: 'failed'; error: unknown }

export type RemoteSaveCompletion =
  | {
      status: 'written' | 'merged' | 'reloaded'
      identity?: RemoteResourceIdentity
    }
  | { status: 'failed'; error: unknown }

export const RemoteStorageSaveCoordinator = Symbol('RemoteStorageSaveCoordinator')

export interface RemoteStorageSaveCoordinator {
  handles(resource: URI): boolean
  target(resource: URI): RemoteStorageSaveTarget | undefined
  prepareSave(resource: URI, content: string): Promise<RemoteSavePreparation>
  writePrepared(preparation: RemoteSavePreparation): Promise<RemoteSaveCompletion>
  completeSave(resource: URI, result: RemoteSaveResult): Promise<RemoteSaveCompletion>
}

@injectable()
export class RemoteStorageSaveCoordinatorImpl implements RemoteStorageSaveCoordinator {
  @inject(RemoteWorkspaceProviderRegistry)
  protected readonly remoteProviders: RemoteWorkspaceProviderRegistry

  @inject(RemoteStorageProviderRegistry)
  protected readonly providers: RemoteStorageProviderRegistry

  @inject(RemoteStorageRevisionService)
  protected readonly revisions: RemoteStorageRevisionService

  @inject(CommandService)
  protected readonly commands: CommandService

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
    const provider = this.providers.getByScheme(resource.scheme)
    if (!provider) {
      return {
        ...target,
        resource: resource.toString(),
        content,
        transport: 'filesystem',
      }
    }
    if (
      provider.id !== target.providerId ||
      !provider.capabilities.includes(
        RemoteStorageProviderCapabilities.EXPECTED_REVISION_WRITES,
      )
    ) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/saveExpectedRevisionUnsupported',
          'The {0} provider cannot safely write this remote file with revision checking.',
          target.providerLabel,
        ),
      )
    }
    const identity = await this.revisions.prepareWrite(resource)
    return {
      ...target,
      resource: resource.toString(),
      content,
      transport: 'provider-operation',
      identity,
      expectedRevision: identity.revision,
    }
  }

  async writePrepared(preparation: RemoteSavePreparation): Promise<RemoteSaveCompletion> {
    if (
      preparation.transport !== 'provider-operation' ||
      !preparation.identity ||
      !preparation.expectedRevision
    ) {
      return {
        status: 'failed',
        error: new Error('This remote save is not prepared for a provider operation.'),
      }
    }
    const resource = new URI(preparation.resource)
    try {
      // Resolve once more immediately before dispatch. The provider also
      // performs the authoritative compare-and-swap check during the write.
      const current = await this.revisions.prepareWrite(resource)
      if (current.revision !== preparation.expectedRevision) {
        throw new Error(
          nls.localize(
            'rockit/remoteStorage/saveRevisionChanged',
            '“{0}” changed remotely after the version you loaded or reviewed. Refresh and review the newer version before saving.',
            resource.path.name || resource.toString(),
          ),
        )
      }
      const result = await this.commands.executeCommand<
        RemoteStorageOperationResponse<'writeFile'>
      >(RemoteStorageProviderCommands.EXECUTE, {
        providerId: preparation.providerId,
        operation: RemoteStorageProviderOperations.WRITE_FILE,
        input: {
          resource: {
            providerId: current.providerId,
            ...(current.accountId ? { accountId: current.accountId } : {}),
            rootId: current.rootId,
            fileId: current.fileId,
          },
          expectedRevision: preparation.expectedRevision,
          contentBase64: this.toBase64(preparation.content),
        },
      })
      if (!result?.ok) {
        throw new Error(
          result?.error.message ??
            nls.localize(
              'rockit/remoteStorage/saveProviderWriteFailed',
              'The remote storage provider could not write the file.',
            ),
        )
      }
      await this.revisions.commitWrite(resource, result.value.identity)
      return { status: 'written', identity: result.value.identity }
    } catch (error) {
      return { status: 'failed', error }
    }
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

  protected toBase64(value: string): string {
    const bytes = new TextEncoder().encode(value)
    let binary = ''
    const chunkSize = 0x8000
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))
    }
    return btoa(binary)
  }
}
