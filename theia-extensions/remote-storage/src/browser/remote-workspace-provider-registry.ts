// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { Disposable } from '@theia/core/lib/common'
import { injectable } from '@theia/core/shared/inversify'

export interface RemoteWorkspaceProvider {
  id: string
  label: string
  scheme: string
  workspaceUriFromHash?(locationHash: string): string | undefined
}

/**
 * Registry used by remote workspace routing.
 *
 * Provider descriptors remain known after an active registration is disposed.
 * This lets a persisted workspace report which provider is unavailable and
 * preserves its URI for a later retry.
 */
@injectable()
export class RemoteWorkspaceProviderRegistry {
  protected readonly knownByScheme = new Map<string, RemoteWorkspaceProvider>()
  protected readonly activeByScheme = new Map<string, RemoteWorkspaceProvider>()

  declare(provider: RemoteWorkspaceProvider): RemoteWorkspaceProvider {
    const normalized = this.normalize(provider)
    this.assertCompatible(normalized)
    this.knownByScheme.set(normalized.scheme, normalized)
    return normalized
  }

  register(provider: RemoteWorkspaceProvider): Disposable {
    const normalized = this.normalize(provider)
    this.assertCompatible(normalized)
    if (this.activeByScheme.has(normalized.scheme)) {
      throw new Error(
        `Remote workspace provider '${normalized.id}' is already registered.`,
      )
    }
    this.knownByScheme.set(normalized.scheme, normalized)
    this.activeByScheme.set(normalized.scheme, normalized)
    return Disposable.create(() => {
      if (this.activeByScheme.get(normalized.scheme) === normalized) {
        this.activeByScheme.delete(normalized.scheme)
      }
    })
  }

  protected assertCompatible(provider: RemoteWorkspaceProvider): void {
    const normalized = provider
    const existing = this.knownByScheme.get(normalized.scheme)
    if (existing && existing.id !== normalized.id) {
      throw new Error(
        `Remote workspace scheme '${normalized.scheme}' is already owned by '${existing.id}'.`,
      )
    }
    const existingScheme = Array.from(this.knownByScheme.values()).find(
      (candidate) =>
        candidate.id === normalized.id && candidate.scheme !== normalized.scheme,
    )
    if (existingScheme) {
      throw new Error(
        `Remote workspace provider '${normalized.id}' is already declared for scheme '${existingScheme.scheme}'.`,
      )
    }
  }

  get(scheme: string): RemoteWorkspaceProvider | undefined {
    return this.activeByScheme.get(this.normalizeScheme(scheme))
  }

  getKnown(scheme: string): RemoteWorkspaceProvider | undefined {
    return this.knownByScheme.get(this.normalizeScheme(scheme))
  }

  isKnownScheme(scheme: string): boolean {
    return this.knownByScheme.has(this.normalizeScheme(scheme))
  }

  workspaceUriFromHash(locationHash: string): string | undefined {
    for (const provider of this.knownByScheme.values()) {
      const workspaceUri = provider.workspaceUriFromHash?.(locationHash)
      if (workspaceUri) {
        return workspaceUri
      }
    }
    return undefined
  }

  protected normalize(provider: RemoteWorkspaceProvider): RemoteWorkspaceProvider {
    if (!provider || typeof provider !== 'object') {
      throw new Error('Remote workspace provider registration must be an object.')
    }
    const id = provider.id?.trim()
    if (!id || !/^[a-z][a-z0-9.-]*$/.test(id)) {
      throw new Error(`Invalid remote workspace provider id '${String(provider.id)}'.`)
    }
    const label = provider.label?.trim()
    if (!label) {
      throw new Error(`Remote workspace provider '${id}' requires a label.`)
    }
    const scheme = this.normalizeScheme(provider.scheme)
    if (!scheme || !/^[a-z][a-z0-9+.-]*$/.test(scheme)) {
      throw new Error(
        `Remote workspace provider '${id}' has invalid scheme '${String(provider.scheme)}'.`,
      )
    }
    if (
      provider.workspaceUriFromHash !== undefined &&
      typeof provider.workspaceUriFromHash !== 'function'
    ) {
      throw new Error(
        `Remote workspace provider '${id}' has an invalid workspace hash resolver.`,
      )
    }
    return { ...provider, id, label, scheme }
  }

  protected normalizeScheme(scheme: string): string {
    return scheme?.trim().toLowerCase() ?? ''
  }
}
