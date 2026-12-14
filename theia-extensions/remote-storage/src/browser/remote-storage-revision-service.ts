// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { StorageService } from '@theia/core/lib/browser/storage-service'
import { CommandService, nls } from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { inject, injectable } from '@theia/core/shared/inversify'
import {
  isSameRemoteResource,
  RemoteResourceIdentity,
} from '../common/remote-resource-identity'
import {
  RemoteStorageOperationResponse,
  RemoteStorageProviderCapabilities,
  RemoteStorageProviderCommands,
  RemoteStorageProviderOperations,
  RemoteStorageProviderRegistration,
  RemoteStorageResource,
} from '../common/remote-storage-provider-protocol'
import { RemoteStorageProviderRegistry } from './remote-storage-provider-registry'

const STORAGE_KEY = 'rockit.remote-storage.accepted-revisions.v1'

interface AcceptedRevision {
  resource: string
  identity: RemoteResourceIdentity
  source: 'loaded' | 'reviewed' | 'written' | 'equivalent'
}

/** Persists the exact remote revision that the user loaded, reviewed, or wrote. */
@injectable()
export class RemoteStorageRevisionService {
  @inject(StorageService)
  protected readonly storage: StorageService

  @inject(CommandService)
  protected readonly commands: CommandService

  @inject(RemoteStorageProviderRegistry)
  protected readonly providers: RemoteStorageProviderRegistry

  protected readonly accepted = new Map<string, AcceptedRevision>()
  protected loadPromise: Promise<void> | undefined

  /** Capture the revision from which a newly opened workspace was loaded. */
  async observeLoaded(resource: URI): Promise<RemoteResourceIdentity | undefined> {
    await this.load()
    const resolved = await this.tryResolve(resource)
    if (!resolved) return undefined
    await this.remember(resource, resolved.identity, 'loaded')
    return resolved.identity
  }

  /** Accept the exact revision displayed by merge review. */
  async acceptReviewed(
    resource: URI,
    reviewedRevision: string,
  ): Promise<RemoteResourceIdentity> {
    await this.load()
    const current = await this.resolve(resource)
    if (current.identity.revision !== reviewedRevision) {
      throw this.staleRevisionError(resource)
    }
    await this.remember(resource, current.identity, 'reviewed')
    return current.identity
  }

  /** Accept a newer revision after its parsed content was proven to add no remote changes. */
  async acceptEquivalent(
    resource: URI,
    equivalentRevision: string,
  ): Promise<RemoteResourceIdentity> {
    await this.load()
    const current = await this.resolve(resource)
    if (current.identity.revision !== equivalentRevision) {
      throw this.staleRevisionError(resource)
    }
    await this.remember(resource, current.identity, 'equivalent')
    return current.identity
  }

  /** Resolve the latest revision and require it to match the accepted baseline. */
  async prepareWrite(resource: URI): Promise<RemoteResourceIdentity> {
    await this.load()
    const current = await this.resolve(resource)
    const accepted = this.accepted.get(resource.toString())
    if (!accepted) {
      throw new Error(
        nls.localize(
          'rockit/remoteStorage/saveRevisionUnavailable',
          'RocKIT has no loaded revision for “{0}”. Refresh or reopen the remote workspace before saving.',
          resource.path.name || resource.toString(),
        ),
      )
    }
    if (
      !isSameRemoteResource(accepted.identity, current.identity) ||
      accepted.identity.revision !== current.identity.revision
    ) {
      throw this.staleRevisionError(resource)
    }
    return current.identity
  }

  /** Advance the durable baseline only after the provider confirms the write. */
  async commitWrite(resource: URI, identity: RemoteResourceIdentity): Promise<void> {
    await this.load()
    const previous = this.accepted.get(resource.toString())
    if (previous && !isSameRemoteResource(previous.identity, identity)) {
      throw new Error('The remote provider returned a different resource after Save.')
    }
    await this.remember(resource, identity, 'written')
  }

  async acceptedIdentity(resource: URI): Promise<RemoteResourceIdentity | undefined> {
    await this.load()
    const identity = this.accepted.get(resource.toString())?.identity
    return identity ? this.copy(identity) : undefined
  }

  /** Resolve the provider's latest identity without accepting that revision. */
  async currentIdentity(resource: URI): Promise<RemoteResourceIdentity | undefined> {
    const resolved = await this.tryResolve(resource)
    return resolved ? this.copy(resolved.identity) : undefined
  }

  protected async resolve(resource: URI): Promise<RemoteStorageResource> {
    const provider = this.requireRevisionProvider(resource)
    const result = await this.commands.executeCommand<
      RemoteStorageOperationResponse<'resolveResource'>
    >(RemoteStorageProviderCommands.EXECUTE, {
      providerId: provider.id,
      operation: RemoteStorageProviderOperations.RESOLVE_RESOURCE,
      input: { uri: resource.toString() },
    })
    if (!result?.ok) {
      throw new Error(
        result?.error.message ??
          `The ${provider.displayName} resource revision could not be resolved.`,
      )
    }
    return result.value
  }

  protected async tryResolve(resource: URI): Promise<RemoteStorageResource | undefined> {
    if (!this.providers.getByScheme(resource.scheme)) return undefined
    return this.resolve(resource)
  }

  protected requireRevisionProvider(resource: URI): RemoteStorageProviderRegistration {
    const provider = this.providers.getByScheme(resource.scheme)
    if (!provider) {
      throw new Error(`No active remote-storage provider handles '${resource.scheme}'.`)
    }
    if (
      !provider.capabilities.includes(
        RemoteStorageProviderCapabilities.STABLE_RESOURCE_IDENTITIES,
      ) ||
      !provider.capabilities.includes(
        RemoteStorageProviderCapabilities.RESOURCE_REVISIONS,
      )
    ) {
      throw new Error(
        `The ${provider.displayName} provider does not expose stable resource revisions.`,
      )
    }
    return provider
  }

  protected staleRevisionError(resource: URI): Error {
    return new Error(
      nls.localize(
        'rockit/remoteStorage/saveRevisionChanged',
        '“{0}” changed remotely after the version you loaded or reviewed. Refresh and review the newer version before saving.',
        resource.path.name || resource.toString(),
      ),
    )
  }

  protected load(): Promise<void> {
    if (!this.loadPromise) {
      this.loadPromise = this.storage
        .getData<AcceptedRevision[]>(STORAGE_KEY)
        .then((entries) => {
          for (const entry of entries ?? []) {
            if (this.validEntry(entry)) {
              this.accepted.set(entry.resource, this.copy(entry))
            }
          }
        })
        .catch(() => undefined)
    }
    return this.loadPromise
  }

  protected async remember(
    resource: URI,
    identity: RemoteResourceIdentity,
    source: AcceptedRevision['source'],
  ): Promise<void> {
    const entry: AcceptedRevision = {
      resource: resource.toString(),
      identity: this.copy(identity),
      source,
    }
    this.accepted.set(entry.resource, entry)
    await this.storage.setData(STORAGE_KEY, [...this.accepted.values()])
  }

  protected validEntry(value: unknown): value is AcceptedRevision {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const entry = value as Partial<AcceptedRevision>
    const identity = entry.identity
    return (
      typeof entry.resource === 'string' &&
      entry.resource.length > 0 &&
      (entry.source === 'loaded' ||
        entry.source === 'reviewed' ||
        entry.source === 'written' ||
        entry.source === 'equivalent') &&
      Boolean(identity) &&
      typeof identity?.providerId === 'string' &&
      typeof identity.rootId === 'string' &&
      typeof identity.fileId === 'string' &&
      typeof identity.revision === 'string' &&
      typeof identity.path === 'string'
    )
  }

  protected copy<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T
  }
}
