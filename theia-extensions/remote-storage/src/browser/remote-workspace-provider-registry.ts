// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { Disposable } from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { injectable, postConstruct } from '@theia/core/shared/inversify'

const STORAGE_KEY = 'rockit.remote-storage.workspace-providers.v1'

interface PersistedRemoteWorkspaceProvider {
  id: string
  label: string
  scheme: string
}

interface WorkspaceProviderStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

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
  protected browserStorage: WorkspaceProviderStorage | undefined

  @postConstruct()
  protected init(): void {
    this.browserStorage ??=
      typeof window !== 'undefined' ? window.localStorage : undefined
    this.load()
    // Keep an old Electron gdrive: workspace recognizable after the Drive
    // plugin has been removed, so the migration UI can recover its URI.
    if (typeof window !== 'undefined' && (window as any).electronTheiaCore) {
      this.declare({ id: 'google-drive', label: 'Google Drive', scheme: 'gdrive' })
    }
  }

  get ready(): Promise<void> {
    return Promise.resolve()
  }

  declare(provider: RemoteWorkspaceProvider): RemoteWorkspaceProvider {
    const normalized = this.normalize(provider)
    this.assertCompatible(normalized)
    this.knownByScheme.set(normalized.scheme, normalized)
    this.schedulePersist()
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
    this.schedulePersist()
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
    try {
      const value = decodeURI(locationHash.startsWith('#') ? locationHash.slice(1) : '')
      const uri = new URI(value)
      if (uri.scheme && this.isKnownScheme(uri.scheme)) {
        return value
      }
    } catch {
      // An unrelated or malformed location hash is not a remote workspace.
    }
    return undefined
  }

  protected load(): void {
    let stored: PersistedRemoteWorkspaceProvider[]
    try {
      const serialized = this.browserStorage?.getItem(STORAGE_KEY)
      stored = serialized
        ? (JSON.parse(serialized) as PersistedRemoteWorkspaceProvider[])
        : []
    } catch {
      return
    }
    if (!Array.isArray(stored)) return
    for (const provider of stored) {
      try {
        const normalized = this.normalize(provider)
        this.assertCompatible(normalized)
        if (!this.knownByScheme.has(normalized.scheme)) {
          this.knownByScheme.set(normalized.scheme, normalized)
        }
      } catch {
        // Ignore stale or malformed persisted provider descriptors.
      }
    }
  }

  protected schedulePersist(): void {
    if (!this.browserStorage) return
    try {
      this.browserStorage.setItem(
        STORAGE_KEY,
        JSON.stringify(
          Array.from(this.knownByScheme.values(), ({ id, label, scheme }) => ({
            id,
            label,
            scheme,
          })),
        ),
      )
    } catch {
      // Workspace routing still works for this session if persistence is unavailable.
    }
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
