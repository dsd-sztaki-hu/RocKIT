// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { RemoteResourceIdentity } from '../../src/common/remote-resource-identity'
import {
  RemoteStorageChange,
  RemoteStorageChangePage,
  RemoteStorageGetChangesInput,
  RemoteStorageOperationResult,
  RemoteStorageProviderCapabilities,
  RemoteStorageProviderErrorCode,
  RemoteStorageProviderErrorCodes,
  RemoteStorageProviderOperation,
  RemoteStorageProviderOperations,
  RemoteStorageProviderRegistration,
  RemoteStorageResolveResourceInput,
  RemoteStorageResource,
  RemoteStorageRoot,
  RemoteStorageSelectRootInput,
  RemoteStorageWriteFileInput,
  RemoteStorageWriteFileResult,
  ROCKIT_REMOTE_STORAGE_PROVIDER_PROTOCOL_VERSION,
} from '../../src/common/remote-storage-provider-protocol'

interface InMemoryEntry {
  fileId: string
  kind: 'file' | 'folder'
  path: string
  content: Uint8Array
  revision: number
  modifiedAt: number
}

interface SequencedChange {
  sequence: number
  change: RemoteStorageChange
}

export const IN_MEMORY_PROVIDER_ID = 'in-memory-storage'
export const IN_MEMORY_EXTENSION_ID = 'rockit.in-memory-storage-provider'
export const IN_MEMORY_SCHEME = 'memory-storage'

const ACCOUNT_ID = 'memory-account'
const ROOT_ID = 'memory-root'
const ROOT_NAME = 'Conformance Dataset'
const ROOT_URI = `${IN_MEMORY_SCHEME}://${ACCOUNT_ID}/${ROOT_ID}/${encodeURIComponent(ROOT_NAME)}`

const COMMANDS = {
  SELECT_ROOT: 'rockit.inMemoryStorage.selectRoot',
  RESOLVE_RESOURCE: 'rockit.inMemoryStorage.resolveResource',
  GET_CHANGES: 'rockit.inMemoryStorage.getChanges',
  WRITE_FILE: 'rockit.inMemoryStorage.writeFile',
} as const

/**
 * Test-only storage provider used to prove the public provider contract without
 * relying on Google Drive, a network connection, or vendor-specific code.
 */
export class InMemoryRemoteStorageProvider {
  readonly root: RemoteStorageRoot = {
    providerId: IN_MEMORY_PROVIDER_ID,
    accountId: ACCOUNT_ID,
    rootId: ROOT_ID,
    name: ROOT_NAME,
    uri: ROOT_URI,
  }

  readonly registration: RemoteStorageProviderRegistration = {
    id: IN_MEMORY_PROVIDER_ID,
    displayName: 'In-memory Storage',
    extensionId: IN_MEMORY_EXTENSION_ID,
    protocolVersion: ROCKIT_REMOTE_STORAGE_PROVIDER_PROTOCOL_VERSION,
    schemes: [IN_MEMORY_SCHEME],
    capabilities: [
      RemoteStorageProviderCapabilities.ROOT_SELECTION,
      RemoteStorageProviderCapabilities.FILESYSTEM_READ,
      RemoteStorageProviderCapabilities.FILESYSTEM_WRITE,
      RemoteStorageProviderCapabilities.FILESYSTEM_RENAME,
      RemoteStorageProviderCapabilities.STABLE_RESOURCE_IDENTITIES,
      RemoteStorageProviderCapabilities.RESOURCE_REVISIONS,
      RemoteStorageProviderCapabilities.INCREMENTAL_CHANGES,
      RemoteStorageProviderCapabilities.EXPECTED_REVISION_WRITES,
    ],
    operations: {
      [RemoteStorageProviderOperations.SELECT_ROOT]: COMMANDS.SELECT_ROOT,
      [RemoteStorageProviderOperations.RESOLVE_RESOURCE]: COMMANDS.RESOLVE_RESOURCE,
      [RemoteStorageProviderOperations.GET_CHANGES]: COMMANDS.GET_CHANGES,
      [RemoteStorageProviderOperations.WRITE_FILE]: COMMANDS.WRITE_FILE,
    },
  }

  protected readonly entries = new Map<string, InMemoryEntry>()
  protected readonly changes: SequencedChange[] = []
  protected sequence = 0
  protected timestamp = 1_794_412_800_000

  constructor(initialMetadata: string) {
    this.addEntry({
      fileId: ROOT_ID,
      kind: 'folder',
      path: '/',
      content: new Uint8Array(),
      revision: 1,
      modifiedAt: this.nextTimestamp(),
    })
    this.addEntry({
      fileId: 'metadata-file',
      kind: 'file',
      path: '/ro-crate-metadata.json',
      content: new TextEncoder().encode(initialMetadata),
      revision: 1,
      modifiedAt: this.nextTimestamp(),
    })
  }

  async executeCommand(commandId: string, input: unknown): Promise<unknown> {
    switch (commandId) {
      case COMMANDS.SELECT_ROOT:
        return this.selectRoot(input as RemoteStorageSelectRootInput)
      case COMMANDS.RESOLVE_RESOURCE:
        return this.resolveResource(input as RemoteStorageResolveResourceInput)
      case COMMANDS.GET_CHANGES:
        return this.getChanges(input as RemoteStorageGetChangesInput)
      case COMMANDS.WRITE_FILE:
        return this.writeFile(input as RemoteStorageWriteFileInput)
      default:
        throw new Error(`Unknown in-memory provider command '${commandId}'.`)
    }
  }

  /** Standard filesystem-channel read used alongside the custom protocol. */
  readFile(pathOrUri: string): Uint8Array {
    const entry = this.findByPath(this.pathFromLocator(pathOrUri))
    if (!entry || entry.kind !== 'file') {
      throw new Error(`In-memory file '${pathOrUri}' was not found.`)
    }
    return entry.content.slice()
  }

  /** Simulates a remote actor updating a file outside RocKIT. */
  writeRemote(path: string, content: string): RemoteResourceIdentity {
    const entry = this.findByPath(this.normalizePath(path))
    if (!entry || entry.kind !== 'file') {
      throw new Error(`In-memory file '${path}' was not found.`)
    }
    return this.updateEntry(entry, new TextEncoder().encode(content), 'modified')
  }

  /** Standard filesystem-channel rename used to verify stable identity. */
  rename(path: string, newPath: string): RemoteResourceIdentity {
    const entry = this.findByPath(this.normalizePath(path))
    if (!entry) {
      throw new Error(`In-memory resource '${path}' was not found.`)
    }
    const normalizedNewPath = this.normalizePath(newPath)
    if (this.findByPath(normalizedNewPath)) {
      throw new Error(`In-memory resource '${newPath}' already exists.`)
    }
    const previousPath = entry.path
    const previousRevision = String(entry.revision)
    entry.path = normalizedNewPath
    entry.revision += 1
    entry.modifiedAt = this.nextTimestamp()
    const identity = this.identity(entry)
    this.recordChange({
      kind: 'renamed',
      identity,
      resourceKind: entry.kind,
      previousPath,
      previousRevision,
    })
    return identity
  }

  protected selectRoot(
    input: RemoteStorageSelectRootInput,
  ): RemoteStorageOperationResult<{ cancelled: false; root: RemoteStorageRoot }> {
    if (!input || (input.purpose !== 'workspace' && input.purpose !== 'data-source')) {
      return this.failure(
        RemoteStorageProviderErrorCodes.INVALID_REQUEST,
        'A workspace or data-source purpose is required.',
        RemoteStorageProviderOperations.SELECT_ROOT,
      )
    }
    return { ok: true, value: { cancelled: false, root: this.copy(this.root) } }
  }

  protected resolveResource(
    input: RemoteStorageResolveResourceInput,
  ): RemoteStorageOperationResult<RemoteStorageResource> {
    const scopeError = this.validateRoot(
      input?.root ?? (input?.uri ? this.root : undefined),
    )
    if (scopeError) {
      return this.failure(
        RemoteStorageProviderErrorCodes.INVALID_REQUEST,
        scopeError,
        RemoteStorageProviderOperations.RESOLVE_RESOURCE,
      )
    }
    const locators = [input.uri, input.path, input.fileId].filter(
      (value) => typeof value === 'string' && value.length > 0,
    )
    if (locators.length !== 1) {
      return this.failure(
        RemoteStorageProviderErrorCodes.INVALID_REQUEST,
        'Exactly one resource locator is required.',
        RemoteStorageProviderOperations.RESOLVE_RESOURCE,
      )
    }
    if (input.uri && !input.uri.startsWith(`${this.root.uri}/`)) {
      return this.failure(
        RemoteStorageProviderErrorCodes.INVALID_REQUEST,
        'The resource URI is outside the selected root.',
        RemoteStorageProviderOperations.RESOLVE_RESOURCE,
      )
    }
    const entry = input.fileId
      ? this.entries.get(input.fileId)
      : this.findByPath(this.pathFromLocator(input.uri ?? input.path ?? ''))
    if (!entry) {
      return this.failure(
        RemoteStorageProviderErrorCodes.NOT_FOUND,
        'The in-memory resource was not found.',
        RemoteStorageProviderOperations.RESOLVE_RESOURCE,
      )
    }
    return { ok: true, value: this.resource(entry) }
  }

  protected getChanges(
    input: RemoteStorageGetChangesInput,
  ): RemoteStorageOperationResult<RemoteStorageChangePage> {
    const scopeError = this.validateRoot(input?.root)
    if (scopeError) {
      return this.failure(
        RemoteStorageProviderErrorCodes.INVALID_REQUEST,
        scopeError,
        RemoteStorageProviderOperations.GET_CHANGES,
      )
    }
    if (input.cursor === undefined) {
      return {
        ok: true,
        value: {
          changes: [],
          nextCursor: this.cursor(this.sequence),
          checkedAt: this.nextTimestamp(),
        },
      }
    }
    const after = this.parseCursor(input.cursor)
    if (after === undefined) {
      return this.failure(
        RemoteStorageProviderErrorCodes.INVALID_REQUEST,
        `Invalid change cursor '${input.cursor}'.`,
        RemoteStorageProviderOperations.GET_CHANGES,
      )
    }
    const pageSize = Math.max(1, Math.floor(input.pageSize ?? 100))
    const available = this.changes.filter((entry) => entry.sequence > after)
    const selected = available.slice(0, pageSize)
    const lastSequence =
      selected.length > 0 ? selected[selected.length - 1].sequence : this.sequence
    return {
      ok: true,
      value: {
        changes: selected.map((entry) => this.copy(entry.change)),
        nextCursor: this.cursor(lastSequence),
        hasMore: available.length > selected.length || undefined,
        checkedAt: this.nextTimestamp(),
      },
    }
  }

  protected writeFile(
    input: RemoteStorageWriteFileInput,
  ): RemoteStorageOperationResult<RemoteStorageWriteFileResult> {
    const scopeError = this.validateRoot(input?.resource)
    if (scopeError || !input?.resource.fileId) {
      return this.failure(
        RemoteStorageProviderErrorCodes.INVALID_REQUEST,
        scopeError ?? 'A resource file ID is required.',
        RemoteStorageProviderOperations.WRITE_FILE,
      )
    }
    const entry = this.entries.get(input.resource.fileId)
    if (!entry || entry.kind !== 'file') {
      return this.failure(
        RemoteStorageProviderErrorCodes.NOT_FOUND,
        'The in-memory file was not found.',
        RemoteStorageProviderOperations.WRITE_FILE,
      )
    }
    if (input.expectedRevision !== String(entry.revision)) {
      return this.failure(
        RemoteStorageProviderErrorCodes.REVISION_MISMATCH,
        'The in-memory file changed after it was read.',
        RemoteStorageProviderOperations.WRITE_FILE,
      )
    }
    let content: Uint8Array
    try {
      content = Uint8Array.from(Buffer.from(input.contentBase64, 'base64'))
    } catch {
      return this.failure(
        RemoteStorageProviderErrorCodes.INVALID_REQUEST,
        'The file content is not valid base64.',
        RemoteStorageProviderOperations.WRITE_FILE,
      )
    }
    return {
      ok: true,
      value: { identity: this.updateEntry(entry, content, 'modified') },
    }
  }

  protected updateEntry(
    entry: InMemoryEntry,
    content: Uint8Array,
    kind: RemoteStorageChange['kind'],
  ): RemoteResourceIdentity {
    const previousRevision = String(entry.revision)
    entry.content = content.slice()
    entry.revision += 1
    entry.modifiedAt = this.nextTimestamp()
    const identity = this.identity(entry)
    this.recordChange({
      kind,
      identity,
      resourceKind: entry.kind,
      previousRevision,
    })
    return identity
  }

  protected resource(entry: InMemoryEntry): RemoteStorageResource {
    const name =
      entry.path === '/' ? ROOT_NAME : entry.path.slice(entry.path.lastIndexOf('/') + 1)
    return {
      identity: this.identity(entry),
      kind: entry.kind,
      name,
      parentFileId: entry.path === '/' ? undefined : ROOT_ID,
      size: entry.kind === 'file' ? entry.content.byteLength : undefined,
    }
  }

  protected identity(entry: InMemoryEntry): RemoteResourceIdentity {
    return {
      providerId: IN_MEMORY_PROVIDER_ID,
      accountId: ACCOUNT_ID,
      rootId: ROOT_ID,
      fileId: entry.fileId,
      revision: String(entry.revision),
      path: entry.path,
      modifiedAt: entry.modifiedAt,
    }
  }

  protected validateRoot(
    root: { providerId?: string; accountId?: string; rootId?: string } | undefined,
  ): string | undefined {
    if (
      !root ||
      root.providerId !== IN_MEMORY_PROVIDER_ID ||
      root.accountId !== ACCOUNT_ID ||
      root.rootId !== ROOT_ID
    ) {
      return 'The request is outside the in-memory provider root.'
    }
    return undefined
  }

  protected pathFromLocator(locator: string): string {
    if (locator === ROOT_URI) {
      return '/'
    }
    if (locator.startsWith(`${ROOT_URI}/`)) {
      return this.normalizePath(locator.slice(ROOT_URI.length))
    }
    return this.normalizePath(locator)
  }

  protected normalizePath(path: string): string {
    const normalized = `/${path}`.replace(/\/{2,}/g, '/')
    return normalized.length > 1 && normalized.endsWith('/')
      ? normalized.slice(0, -1)
      : normalized
  }

  protected addEntry(entry: InMemoryEntry): void {
    this.entries.set(entry.fileId, entry)
  }

  protected findByPath(path: string): InMemoryEntry | undefined {
    return Array.from(this.entries.values()).find((entry) => entry.path === path)
  }

  protected recordChange(change: RemoteStorageChange): void {
    this.sequence += 1
    this.changes.push({ sequence: this.sequence, change: this.copy(change) })
  }

  protected cursor(sequence: number): string {
    return `memory:${sequence}`
  }

  protected parseCursor(cursor: string): number | undefined {
    const match = /^memory:(\d+)$/.exec(cursor)
    if (!match) {
      return undefined
    }
    const value = Number(match[1])
    return value <= this.sequence ? value : undefined
  }

  protected nextTimestamp(): number {
    this.timestamp += 1
    return this.timestamp
  }

  protected failure(
    code: RemoteStorageProviderErrorCode,
    message: string,
    operation: RemoteStorageProviderOperation,
  ): RemoteStorageOperationResult<never> {
    return {
      ok: false,
      error: {
        type: 'remote-storage-provider-error',
        code,
        message,
        providerId: IN_MEMORY_PROVIDER_ID,
        operation,
      },
    }
  }

  protected copy<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T
  }
}
