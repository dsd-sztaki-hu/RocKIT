// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { Emitter, Event } from '@theia/core/lib/common'
import { injectable } from '@theia/core/shared/inversify'
import {
  isRemoteStorageProviderError,
  RemoteStorageChangeKind,
  RemoteStorageChangesReport,
  RemoteStorageConnectionState,
  RemoteStorageConnectionStatus,
  RemoteStorageConnectionStatusReport,
  RemoteStorageProviderCapabilities,
  RemoteStorageProviderCapability,
  RemoteStorageProviderCommands,
  RemoteStorageProviderOperation,
  RemoteStorageProviderOperations,
  RemoteStorageProviderRegistration,
  RemoteStorageProviderRegistrationMessage,
  RemoteStorageProviderUnregistrationMessage,
  ROCKIT_REMOTE_STORAGE_PROVIDER_PROTOCOL_VERSION,
} from '../common/remote-storage-provider-protocol'

const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9.-]*$/
const EXTENSION_ID_PATTERN = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/i
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*$/
const COMMAND_ID_PATTERN = /^[a-z0-9][a-z0-9._:-]*$/i

const KNOWN_CAPABILITIES = new Set<string>(
  Object.values(RemoteStorageProviderCapabilities),
)
const KNOWN_OPERATIONS = new Set<string>(Object.values(RemoteStorageProviderOperations))
const RESERVED_COMMAND_IDS = new Set<string>(Object.values(RemoteStorageProviderCommands))
const CONNECTION_STATES = new Set<RemoteStorageConnectionState>([
  'unknown',
  'connecting',
  'connected',
  'disconnected',
  'expired',
  'error',
])
const CHANGE_KINDS = new Set<RemoteStorageChangeKind>([
  'created',
  'modified',
  'deleted',
  'renamed',
  'moved',
])

export interface RemoteStorageProviderRegistryChange {
  type: 'registered' | 'unregistered'
  provider: RemoteStorageProviderRegistration
}

/** Registry for serializable plugin-host provider descriptors and reports. */
@injectable()
export class RemoteStorageProviderRegistry {
  protected readonly providers = new Map<string, RemoteStorageProviderRegistration>()
  protected readonly connectionStatuses = new Map<string, RemoteStorageConnectionStatus>()

  protected readonly onDidChangeProvidersEmitter =
    new Emitter<RemoteStorageProviderRegistryChange>()
  readonly onDidChangeProviders: Event<RemoteStorageProviderRegistryChange> =
    this.onDidChangeProvidersEmitter.event

  protected readonly onDidReportConnectionStatusEmitter =
    new Emitter<RemoteStorageConnectionStatusReport>()
  readonly onDidReportConnectionStatus: Event<RemoteStorageConnectionStatusReport> =
    this.onDidReportConnectionStatusEmitter.event

  protected readonly onDidReportChangesEmitter = new Emitter<RemoteStorageChangesReport>()
  readonly onDidReportChanges: Event<RemoteStorageChangesReport> =
    this.onDidReportChangesEmitter.event

  register(
    message: RemoteStorageProviderRegistrationMessage,
  ): RemoteStorageProviderRegistration {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      throw new Error('Remote storage provider registration message must be an object.')
    }
    const provider = this.normalizeProvider(message.provider)
    const existing = this.providers.get(provider.id)
    if (existing && existing.extensionId !== provider.extensionId) {
      throw new Error(
        `Remote storage provider '${provider.id}' is already registered by '${existing.extensionId}'.`,
      )
    }

    for (const scheme of provider.schemes) {
      const owner = Array.from(this.providers.values()).find(
        (candidate) => candidate.id !== provider.id && candidate.schemes.includes(scheme),
      )
      if (owner) {
        throw new Error(
          `Remote storage scheme '${scheme}' is already registered by '${owner.id}'.`,
        )
      }
    }

    const stored = this.copy(provider)
    this.providers.set(stored.id, stored)
    this.onDidChangeProvidersEmitter.fire({
      type: 'registered',
      provider: this.copy(stored),
    })
    return this.copy(stored)
  }

  unregister(message: RemoteStorageProviderUnregistrationMessage): boolean {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      throw new Error('Remote storage provider unregistration message must be an object.')
    }
    const providerId = this.requireProviderId(message.providerId)
    const extensionId = this.requireExtensionId(message.extensionId)
    const existing = this.providers.get(providerId)
    if (!existing) {
      return false
    }
    if (existing.extensionId !== extensionId) {
      throw new Error(
        `Remote storage provider '${providerId}' is owned by '${existing.extensionId}', not '${extensionId}'.`,
      )
    }

    this.providers.delete(providerId)
    this.connectionStatuses.delete(providerId)
    this.onDidChangeProvidersEmitter.fire({
      type: 'unregistered',
      provider: this.copy(existing),
    })
    return true
  }

  get(providerId: string): RemoteStorageProviderRegistration | undefined {
    const provider = this.providers.get(providerId)
    return provider ? this.copy(provider) : undefined
  }

  getByScheme(scheme: string): RemoteStorageProviderRegistration | undefined {
    const normalized = scheme?.trim().toLowerCase()
    const provider = Array.from(this.providers.values()).find((candidate) =>
      candidate.schemes.includes(normalized),
    )
    return provider ? this.copy(provider) : undefined
  }

  list(): RemoteStorageProviderRegistration[] {
    return Array.from(this.providers.values(), (provider) => this.copy(provider))
  }

  reportConnectionStatus(report: RemoteStorageConnectionStatusReport): void {
    const provider = this.requireRegisteredReportProvider(report)
    const status = this.normalizeConnectionStatus(report.status, provider.id)
    this.connectionStatuses.set(provider.id, status)
    this.onDidReportConnectionStatusEmitter.fire({
      providerId: provider.id,
      status: this.copy(status),
    })
  }

  getConnectionStatus(providerId: string): RemoteStorageConnectionStatus | undefined {
    const status = this.connectionStatuses.get(providerId)
    return status ? this.copy(status) : undefined
  }

  reportChanges(report: RemoteStorageChangesReport): void {
    const provider = this.requireRegisteredReportProvider(report)
    if (!report.root || typeof report.root !== 'object') {
      throw new Error(
        `Remote storage provider '${provider.id}' reported an invalid root.`,
      )
    }
    if (report.root.providerId !== provider.id) {
      throw new Error(
        `Remote storage change report provider '${report.root.providerId}' does not match '${provider.id}'.`,
      )
    }
    this.requireNonEmptyString(report.root.rootId, 'change report root id')
    if (report.root.accountId !== undefined) {
      this.requireNonEmptyString(report.root.accountId, 'change report account id')
    }
    if (!report.page || typeof report.page !== 'object') {
      throw new Error(
        `Remote storage provider '${provider.id}' reported an invalid page.`,
      )
    }
    if (!Array.isArray(report.page.changes)) {
      throw new Error(
        `Remote storage provider '${provider.id}' reported invalid changes.`,
      )
    }
    this.requireNonEmptyString(report.page.nextCursor, 'change cursor')
    this.requireFiniteNumber(report.page.checkedAt, 'change check time')
    if (report.page.hasMore !== undefined && typeof report.page.hasMore !== 'boolean') {
      throw new Error(
        `Remote storage provider '${provider.id}' reported invalid paging state.`,
      )
    }
    if (
      report.page.resetRequired !== undefined &&
      typeof report.page.resetRequired !== 'boolean'
    ) {
      throw new Error(
        `Remote storage provider '${provider.id}' reported invalid reset state.`,
      )
    }

    for (const change of report.page.changes) {
      if (!change || typeof change !== 'object' || !CHANGE_KINDS.has(change.kind)) {
        throw new Error(
          `Remote storage provider '${provider.id}' reported an invalid change.`,
        )
      }
      if (change.resourceKind !== 'file' && change.resourceKind !== 'folder') {
        throw new Error(
          `Remote storage provider '${provider.id}' reported an invalid resource kind.`,
        )
      }
      const identity = change.identity
      if (
        !identity ||
        identity.providerId !== provider.id ||
        identity.rootId !== report.root.rootId ||
        identity.accountId !== report.root.accountId
      ) {
        throw new Error(
          `Remote storage provider '${provider.id}' reported a change outside its root scope.`,
        )
      }
      this.requireNonEmptyString(identity.fileId, 'resource file id')
      this.requireNonEmptyString(identity.revision, 'resource revision')
      this.requireNonEmptyString(identity.path, 'resource path')
    }

    this.onDidReportChangesEmitter.fire(this.copy(report))
  }

  protected normalizeProvider(
    provider: RemoteStorageProviderRegistration,
  ): RemoteStorageProviderRegistration {
    if (!provider || typeof provider !== 'object' || Array.isArray(provider)) {
      throw new Error('Remote storage provider descriptor must be an object.')
    }
    const id = this.requireProviderId(provider.id)
    const displayName = this.requireNonEmptyString(
      provider.displayName,
      'provider display name',
    )
    const extensionId = this.requireExtensionId(provider.extensionId)
    if (provider.protocolVersion !== ROCKIT_REMOTE_STORAGE_PROVIDER_PROTOCOL_VERSION) {
      throw new Error(
        `Unsupported remote storage provider protocol version '${String(provider.protocolVersion)}'. ` +
          `Expected '${ROCKIT_REMOTE_STORAGE_PROVIDER_PROTOCOL_VERSION}'.`,
      )
    }

    if (!Array.isArray(provider.schemes) || provider.schemes.length === 0) {
      throw new Error(`Remote storage provider '${id}' must declare at least one scheme.`)
    }
    const schemes = provider.schemes.map((scheme) => this.normalizeScheme(scheme, id))
    if (new Set(schemes).size !== schemes.length) {
      throw new Error(`Remote storage provider '${id}' declares duplicate schemes.`)
    }

    if (!Array.isArray(provider.capabilities)) {
      throw new Error(`Remote storage provider '${id}' capabilities must be an array.`)
    }
    const capabilities = provider.capabilities.map((capability) => {
      if (typeof capability !== 'string' || !KNOWN_CAPABILITIES.has(capability)) {
        throw new Error(
          `Remote storage provider '${id}' has unknown capability '${String(capability)}'.`,
        )
      }
      return capability as RemoteStorageProviderCapability
    })
    if (new Set(capabilities).size !== capabilities.length) {
      throw new Error(`Remote storage provider '${id}' declares duplicate capabilities.`)
    }

    if (
      !provider.operations ||
      typeof provider.operations !== 'object' ||
      Array.isArray(provider.operations)
    ) {
      throw new Error(`Remote storage provider '${id}' operations must be an object.`)
    }
    const operations = { ...provider.operations }
    for (const [operation, commandId] of Object.entries(operations)) {
      if (!KNOWN_OPERATIONS.has(operation)) {
        throw new Error(
          `Remote storage provider '${id}' has unknown operation '${operation}'.`,
        )
      }
      if (!this.isCommandId(commandId) || RESERVED_COMMAND_IDS.has(commandId)) {
        throw new Error(
          `Remote storage provider '${id}' has an invalid command for '${operation}'.`,
        )
      }
    }
    const commandIds = Object.values(operations).filter(
      (commandId): commandId is string => commandId !== undefined,
    )
    if (new Set(commandIds).size !== commandIds.length) {
      throw new Error(`Remote storage provider '${id}' reuses an operation command id.`)
    }

    this.validateCapabilities(id, capabilities, operations)
    return {
      id,
      displayName,
      extensionId,
      protocolVersion: ROCKIT_REMOTE_STORAGE_PROVIDER_PROTOCOL_VERSION,
      schemes,
      capabilities,
      operations,
    }
  }

  protected validateCapabilities(
    providerId: string,
    capabilities: readonly RemoteStorageProviderCapability[],
    operations: RemoteStorageProviderRegistration['operations'],
  ): void {
    const has = (capability: RemoteStorageProviderCapability) =>
      capabilities.includes(capability)
    const requireCapability = (capability: RemoteStorageProviderCapability) => {
      if (!has(capability)) {
        throw new Error(
          `Remote storage provider '${providerId}' requires capability '${capability}'.`,
        )
      }
    }
    const requireOperation = (operation: RemoteStorageProviderOperation) => {
      if (!operations[operation]) {
        throw new Error(
          `Remote storage provider '${providerId}' requires operation '${operation}'.`,
        )
      }
    }

    requireCapability(RemoteStorageProviderCapabilities.FILESYSTEM_READ)
    requireCapability(RemoteStorageProviderCapabilities.STABLE_RESOURCE_IDENTITIES)
    requireCapability(RemoteStorageProviderCapabilities.RESOURCE_REVISIONS)
    requireOperation(RemoteStorageProviderOperations.RESOLVE_RESOURCE)

    if (has(RemoteStorageProviderCapabilities.AUTHENTICATION)) {
      requireOperation(RemoteStorageProviderOperations.CONNECT)
      requireOperation(RemoteStorageProviderOperations.DISCONNECT)
      requireOperation(RemoteStorageProviderOperations.GET_CONNECTION_STATUS)
    }
    if (has(RemoteStorageProviderCapabilities.ACCOUNT_SWITCHING)) {
      requireCapability(RemoteStorageProviderCapabilities.AUTHENTICATION)
    }
    if (has(RemoteStorageProviderCapabilities.ROOT_SELECTION)) {
      requireOperation(RemoteStorageProviderOperations.SELECT_ROOT)
    }
    if (has(RemoteStorageProviderCapabilities.INCREMENTAL_CHANGES)) {
      requireOperation(RemoteStorageProviderOperations.GET_CHANGES)
    }
    if (has(RemoteStorageProviderCapabilities.MANUAL_REFRESH)) {
      requireCapability(RemoteStorageProviderCapabilities.INCREMENTAL_CHANGES)
      requireOperation(RemoteStorageProviderOperations.REFRESH)
    }
    if (has(RemoteStorageProviderCapabilities.FILESYSTEM_WRITE)) {
      requireCapability(RemoteStorageProviderCapabilities.EXPECTED_REVISION_WRITES)
    }
    if (has(RemoteStorageProviderCapabilities.EXPECTED_REVISION_WRITES)) {
      requireCapability(RemoteStorageProviderCapabilities.FILESYSTEM_WRITE)
      requireOperation(RemoteStorageProviderOperations.WRITE_FILE)
    }
    if (
      has(RemoteStorageProviderCapabilities.FILESYSTEM_RENAME) ||
      has(RemoteStorageProviderCapabilities.FILESYSTEM_DELETE)
    ) {
      requireCapability(RemoteStorageProviderCapabilities.FILESYSTEM_WRITE)
    }

    const capabilityByOperation: Partial<
      Record<RemoteStorageProviderOperation, RemoteStorageProviderCapability>
    > = {
      connect: RemoteStorageProviderCapabilities.AUTHENTICATION,
      disconnect: RemoteStorageProviderCapabilities.AUTHENTICATION,
      getConnectionStatus: RemoteStorageProviderCapabilities.AUTHENTICATION,
      selectRoot: RemoteStorageProviderCapabilities.ROOT_SELECTION,
      getChanges: RemoteStorageProviderCapabilities.INCREMENTAL_CHANGES,
      refresh: RemoteStorageProviderCapabilities.MANUAL_REFRESH,
      writeFile: RemoteStorageProviderCapabilities.EXPECTED_REVISION_WRITES,
    }
    for (const operation of Object.values(RemoteStorageProviderOperations)) {
      const capability = capabilityByOperation[operation]
      if (operations[operation] && capability && !has(capability)) {
        throw new Error(
          `Remote storage provider '${providerId}' operation '${operation}' requires capability '${capability}'.`,
        )
      }
    }
  }

  protected normalizeConnectionStatus(
    status: RemoteStorageConnectionStatus,
    providerId: string,
  ): RemoteStorageConnectionStatus {
    if (!status || typeof status !== 'object' || !CONNECTION_STATES.has(status.state)) {
      throw new Error(
        `Remote storage provider '${providerId}' reported an invalid connection status.`,
      )
    }
    if (status.checkedAt !== undefined) {
      this.requireFiniteNumber(status.checkedAt, 'connection check time')
    }
    if (status.account) {
      this.requireNonEmptyString(status.account.id, 'connection account id')
      if (status.account.displayName !== undefined) {
        this.requireNonEmptyString(
          status.account.displayName,
          'connection account display name',
        )
      }
    }
    if (status.error && !isRemoteStorageProviderError(status.error)) {
      throw new Error(
        `Remote storage provider '${providerId}' reported an invalid connection error.`,
      )
    }
    if (status.error?.providerId && status.error.providerId !== providerId) {
      throw new Error(
        `Remote storage provider '${providerId}' reported an error for '${status.error.providerId}'.`,
      )
    }
    return this.copy(status)
  }

  protected requireRegisteredReportProvider(
    report: { providerId?: string } | undefined,
  ): RemoteStorageProviderRegistration {
    if (!report || typeof report !== 'object') {
      throw new Error('Remote storage provider report must be an object.')
    }
    const providerId = this.requireProviderId(report.providerId)
    const provider = this.providers.get(providerId)
    if (!provider) {
      throw new Error(`Remote storage provider '${providerId}' is not registered.`)
    }
    return provider
  }

  protected requireProviderId(value: unknown): string {
    if (typeof value !== 'string' || !PROVIDER_ID_PATTERN.test(value.trim())) {
      throw new Error(`Invalid remote storage provider id '${String(value)}'.`)
    }
    return value.trim()
  }

  protected requireExtensionId(value: unknown): string {
    if (typeof value !== 'string' || !EXTENSION_ID_PATTERN.test(value.trim())) {
      throw new Error(`Invalid remote storage provider extension id '${String(value)}'.`)
    }
    return value.trim()
  }

  protected normalizeScheme(value: unknown, providerId: string): string {
    const scheme = typeof value === 'string' ? value.trim().toLowerCase() : ''
    if (!SCHEME_PATTERN.test(scheme)) {
      throw new Error(
        `Remote storage provider '${providerId}' has invalid scheme '${String(value)}'.`,
      )
    }
    return scheme
  }

  protected requireNonEmptyString(value: unknown, name: string): string {
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`Invalid remote storage ${name}.`)
    }
    return value.trim()
  }

  protected requireFiniteNumber(value: unknown, name: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`Invalid remote storage ${name}.`)
    }
    return value
  }

  protected isCommandId(value: unknown): value is string {
    return (
      typeof value === 'string' && value.includes('.') && COMMAND_ID_PATTERN.test(value)
    )
  }

  protected copy<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T
  }
}
