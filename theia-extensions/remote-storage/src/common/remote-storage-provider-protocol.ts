// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { RemoteResourceIdentity } from './remote-resource-identity'

/** Protocol implemented by remote-storage plugins and the RocKIT command bridge. */
export const ROCKIT_REMOTE_STORAGE_PROVIDER_PROTOCOL_VERSION = '1.0'

/**
 * Application-owned command identifiers used across the plugin-host boundary.
 *
 * Provider operations are not callbacks. A registration maps each supported
 * operation to a provider-owned command identifier, and `EXECUTE` dispatches
 * through that command.
 */
export const RemoteStorageProviderCommands = {
  REGISTER: 'rockit.remoteStorage.registerProvider',
  UNREGISTER: 'rockit.remoteStorage.unregisterProvider',
  LIST: 'rockit.remoteStorage.listProviders',
  EXECUTE: 'rockit.remoteStorage.executeOperation',
  REPORT_CONNECTION_STATUS: 'rockit.remoteStorage.reportConnectionStatus',
  REPORT_CHANGES: 'rockit.remoteStorage.reportChanges',
} as const

export const RemoteStorageProviderCapabilities = {
  AUTHENTICATION: 'authentication',
  ACCOUNT_SWITCHING: 'account-switching',
  ROOT_SELECTION: 'root-selection',
  FILESYSTEM_READ: 'filesystem-read',
  FILESYSTEM_WRITE: 'filesystem-write',
  FILESYSTEM_WATCH: 'filesystem-watch',
  FILESYSTEM_RENAME: 'filesystem-rename',
  FILESYSTEM_DELETE: 'filesystem-delete',
  STABLE_RESOURCE_IDENTITIES: 'stable-resource-identities',
  RESOURCE_REVISIONS: 'resource-revisions',
  INCREMENTAL_CHANGES: 'incremental-changes',
  MANUAL_REFRESH: 'manual-refresh',
  EXPECTED_REVISION_WRITES: 'expected-revision-writes',
} as const

export type RemoteStorageProviderCapability =
  (typeof RemoteStorageProviderCapabilities)[keyof typeof RemoteStorageProviderCapabilities]

export const RemoteStorageProviderOperations = {
  CONNECT: 'connect',
  DISCONNECT: 'disconnect',
  GET_CONNECTION_STATUS: 'getConnectionStatus',
  SELECT_ROOT: 'selectRoot',
  RESOLVE_RESOURCE: 'resolveResource',
  GET_CHANGES: 'getChanges',
  REFRESH: 'refresh',
  WRITE_FILE: 'writeFile',
} as const

export type RemoteStorageProviderOperation =
  (typeof RemoteStorageProviderOperations)[keyof typeof RemoteStorageProviderOperations]

/** JSON types accepted by provider-defined diagnostic details. */
export type RemoteStorageJsonValue =
  | string
  | number
  | boolean
  | null
  | RemoteStorageJsonValue[]
  | RemoteStorageJsonObject

export interface RemoteStorageJsonObject {
  [key: string]: RemoteStorageJsonValue
}

/** Stable provider/account/root scope used by operations and change reports. */
export interface RemoteStorageRootReference {
  providerId: string
  accountId?: string
  rootId: string
}

/** Stable provider resource reference without mutable path or revision data. */
export interface RemoteStorageResourceReference extends RemoteStorageRootReference {
  fileId: string
}

/** A user-selected folder that can be mounted as a workspace or data source. */
export interface RemoteStorageRoot extends RemoteStorageRootReference {
  name: string
  uri: string
}

export interface RemoteStorageResource {
  identity: RemoteResourceIdentity
  kind: 'file' | 'folder'
  name: string
  parentFileId?: string
  size?: number
}

export interface RemoteStorageAccount {
  id: string
  displayName?: string
}

export type RemoteStorageConnectionState =
  | 'unknown'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'expired'
  | 'error'

export interface RemoteStorageConnectionStatus {
  state: RemoteStorageConnectionState
  account?: RemoteStorageAccount
  error?: RemoteStorageProviderError
  /** Epoch milliseconds at which the provider established this status. */
  checkedAt?: number
}

export interface RemoteStorageConnectInput {
  /** Ask the provider to show its account chooser even if a session exists. */
  forceAccountSelection?: boolean
}

export interface RemoteStorageDisconnectInput {
  accountId?: string
}

export interface RemoteStorageConnectionStatusInput {
  accountId?: string
}

export interface RemoteStorageSelectRootInput {
  purpose: 'workspace' | 'data-source'
  accountId?: string
}

export type RemoteStorageSelectRootResult =
  | { cancelled: true }
  | { cancelled: false; root: RemoteStorageRoot }

/**
 * Resolve a resource by URI, current path, or stable provider file ID.
 * Exactly one locator must be supplied; B2 validates this at the bridge.
 */
export interface RemoteStorageResolveResourceInput {
  /** Required for path/file-ID lookup; providers derive it from a URI locator. */
  root?: RemoteStorageRootReference
  uri?: string
  path?: string
  fileId?: string
}

export type RemoteStorageChangeKind =
  | 'created'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'moved'

/**
 * A provider change keyed by stable identity.
 *
 * For deletion, `identity` is the last known observation. For rename and move,
 * the current identity contains the new path and `previousPath` contains the
 * former path. `previousRevision` allows the host to retain its merge base.
 */
export interface RemoteStorageChange {
  kind: RemoteStorageChangeKind
  identity: RemoteResourceIdentity
  resourceKind: RemoteStorageResource['kind']
  previousPath?: string
  previousRevision?: string
}

export interface RemoteStorageGetChangesInput {
  root: RemoteStorageRootReference
  /** Opaque cursor returned by the preceding page; omit for the initial page. */
  cursor?: string
  pageSize?: number
}

/** Ask a provider to immediately check all of its currently mounted roots. */
export interface RemoteStorageRefreshInput {
  /** Mounted provider URIs; the provider owns URI-to-native-root resolution. */
  uris: string[]
}

export interface RemoteStorageRefreshResult {
  status: RemoteStorageConnectionStatus
  /** Epoch milliseconds after every requested root completed its check. */
  checkedAt: number
}

export interface RemoteStorageChangePage {
  changes: RemoteStorageChange[]
  /** Opaque cursor to persist after this page has been applied successfully. */
  nextCursor: string
  /** True when the same cursor sequence has another immediately available page. */
  hasMore?: boolean
  /** The cursor expired; discard it and rebuild the mounted-root baseline. */
  resetRequired?: boolean
  /** Epoch milliseconds at which the provider completed this check. */
  checkedAt: number
}

/**
 * Concurrency-safe write for an existing provider resource.
 *
 * `expectedRevision` is opaque and must match the latest provider revision.
 * Binary content uses base64 so the request is JSON serializable across the
 * plugin-host command bridge.
 */
export interface RemoteStorageWriteFileInput {
  resource: RemoteStorageResourceReference
  expectedRevision: string
  contentBase64: string
}

export interface RemoteStorageWriteFileResult {
  identity: RemoteResourceIdentity
}

export const RemoteStorageProviderErrorCodes = {
  INVALID_REQUEST: 'invalid-request',
  AUTHENTICATION_REQUIRED: 'authentication-required',
  AUTHENTICATION_EXPIRED: 'authentication-expired',
  AUTHORIZATION_DENIED: 'authorization-denied',
  NOT_FOUND: 'not-found',
  ALREADY_EXISTS: 'already-exists',
  PERMISSION_DENIED: 'permission-denied',
  READ_ONLY: 'read-only',
  REVISION_MISMATCH: 'revision-mismatch',
  RATE_LIMITED: 'rate-limited',
  QUOTA_EXCEEDED: 'quota-exceeded',
  OFFLINE: 'offline',
  TEMPORARILY_UNAVAILABLE: 'temporarily-unavailable',
  PROVIDER_UNAVAILABLE: 'provider-unavailable',
  UNSUPPORTED: 'unsupported',
  CANCELLED: 'cancelled',
  INTERNAL: 'internal',
} as const

export type RemoteStorageProviderErrorCode =
  (typeof RemoteStorageProviderErrorCodes)[keyof typeof RemoteStorageProviderErrorCodes]

/** Serializable error returned in an operation result instead of throwing. */
export interface RemoteStorageProviderError {
  type: 'remote-storage-provider-error'
  code: RemoteStorageProviderErrorCode
  message: string
  providerId?: string
  operation?: RemoteStorageProviderOperation
  retryable?: boolean
  retryAfterMs?: number
  details?: RemoteStorageJsonObject
}

export type RemoteStorageOperationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: RemoteStorageProviderError }

/** Operation input/output pairs implemented by provider-owned commands. */
export interface RemoteStorageProviderOperationContract {
  connect: {
    input: RemoteStorageConnectInput
    output: RemoteStorageConnectionStatus
  }
  disconnect: {
    input: RemoteStorageDisconnectInput
    output: RemoteStorageConnectionStatus
  }
  getConnectionStatus: {
    input: RemoteStorageConnectionStatusInput
    output: RemoteStorageConnectionStatus
  }
  selectRoot: {
    input: RemoteStorageSelectRootInput
    output: RemoteStorageSelectRootResult
  }
  resolveResource: {
    input: RemoteStorageResolveResourceInput
    output: RemoteStorageResource
  }
  getChanges: {
    input: RemoteStorageGetChangesInput
    output: RemoteStorageChangePage
  }
  refresh: {
    input: RemoteStorageRefreshInput
    output: RemoteStorageRefreshResult
  }
  writeFile: {
    input: RemoteStorageWriteFileInput
    output: RemoteStorageWriteFileResult
  }
}

export type RemoteStorageOperationInput<
  TOperation extends RemoteStorageProviderOperation,
> = RemoteStorageProviderOperationContract[TOperation]['input']

export type RemoteStorageOperationOutput<
  TOperation extends RemoteStorageProviderOperation,
> = RemoteStorageProviderOperationContract[TOperation]['output']

/** Provider-owned command identifier for each supported operation. */
export type RemoteStorageProviderOperationCommands = Partial<
  Record<RemoteStorageProviderOperation, string>
>

/** Serializable descriptor sent by an installed storage-provider plugin. */
export interface RemoteStorageProviderRegistration {
  id: string
  displayName: string
  extensionId: string
  protocolVersion: string
  schemes: string[]
  capabilities: RemoteStorageProviderCapability[]
  operations: RemoteStorageProviderOperationCommands
}

export interface RemoteStorageProviderRegistrationMessage {
  provider: RemoteStorageProviderRegistration
}

export interface RemoteStorageProviderUnregistrationMessage {
  providerId: string
  extensionId: string
}

export type RemoteStorageOperationInvocation<
  TOperation extends RemoteStorageProviderOperation = RemoteStorageProviderOperation,
> = TOperation extends RemoteStorageProviderOperation
  ? {
      providerId: string
      operation: TOperation
      input: RemoteStorageOperationInput<TOperation>
    }
  : never

export type RemoteStorageOperationResponse<
  TOperation extends RemoteStorageProviderOperation,
> = RemoteStorageOperationResult<RemoteStorageOperationOutput<TOperation>>

export interface RemoteStorageConnectionStatusReport {
  providerId: string
  status: RemoteStorageConnectionStatus
}

export interface RemoteStorageChangesReport {
  providerId: string
  root: RemoteStorageRootReference
  page: RemoteStorageChangePage
}

/** Narrow an unknown command result to the protocol's serialized error shape. */
export function isRemoteStorageProviderError(
  value: unknown,
): value is RemoteStorageProviderError {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  const candidate = value as Partial<RemoteStorageProviderError>
  return (
    candidate.type === 'remote-storage-provider-error' &&
    typeof candidate.code === 'string' &&
    Object.values(RemoteStorageProviderErrorCodes).includes(candidate.code) &&
    typeof candidate.message === 'string'
  )
}
