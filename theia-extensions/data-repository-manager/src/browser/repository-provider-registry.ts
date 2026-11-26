// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { injectable } from 'inversify'
import { nls } from '@theia/core/lib/common/nls'

export const ROCKIT_REPOSITORY_PROVIDER_PROTOCOL_VERSION = '1.0'

export const RepositoryProviderCommands = {
  REGISTER: 'rockit.repositories.registerProvider',
  UNREGISTER: 'rockit.repositories.unregisterProvider',
  LIST: 'rockit.repositories.listProviders',
  EXECUTE: 'rockit.repositories.executeOperation',
  REPORT_PROGRESS: 'rockit.repositories.reportProgress',
  PROMPT_REQUIRED_METADATA: 'rockit.repositories.promptRequiredMetadata',
  PROMPT_CREDENTIALS: 'rockit.repositories.promptCredentials',
  CHECKPOINT_CREATE_EXPORT: 'rockit.repositories.checkpointCreateExport',
  CHECKPOINT_UPDATE_EXPORT: 'rockit.repositories.checkpointUpdateExport',
  CHECKPOINT_SYNC_EXPORT: 'rockit.repositories.checkpointSyncExport',
} as const

export interface RepositoryMetadataPromptCondition {
  field: string
  values: string[]
}

/** Serializable text that a provider extension delegates to RocKIT for localization. */
export interface RepositoryLocalizedText {
  key: string
  defaultValue: string
  args?: Array<string | number>
}

export type RepositoryDisplayText = string | RepositoryLocalizedText

export function localizeRepositoryText(value: RepositoryDisplayText | undefined): string | undefined {
  if (value === undefined || typeof value === 'string') return value
  if (!value.key?.startsWith('rockit/') || typeof value.defaultValue !== 'string') {
    return value.defaultValue
  }
  return nls.localize(value.key, value.defaultValue, ...(value.args ?? []))
}

export interface RepositoryMetadataPromptField {
  id: string
  label: RepositoryDisplayText
  type: 'text' | 'date' | 'textarea' | 'select' | 'multiselect'
  defaultValue?: string
  defaultValues?: string[]
  description?: RepositoryDisplayText
  helpText?: RepositoryDisplayText
  required?: boolean
  searchable?: boolean
  options?: Array<{ value: string; label: RepositoryDisplayText }>
  visibleWhen?: RepositoryMetadataPromptCondition
}

export interface RepositoryRequiredMetadataPrompt {
  kind: 'form'
  title: RepositoryDisplayText
  description?: RepositoryDisplayText
  acceptLabel?: RepositoryDisplayText
  fields: RepositoryMetadataPromptField[]
}

export interface RepositoryCredentialPromptField {
  id: string
  label: RepositoryDisplayText
  type: 'text' | 'password'
  description?: RepositoryDisplayText
  placeholder?: RepositoryDisplayText
  required?: boolean
}

export interface RepositoryCredentialPrompt {
  kind: 'credentials'
  title: RepositoryDisplayText
  description?: RepositoryDisplayText
  acceptLabel?: RepositoryDisplayText
  fields: RepositoryCredentialPromptField[]
}

export type RepositoryOperation =
  | 'authenticate'
  | 'authenticationStatus'
  | 'disconnect'
  | 'detect'
  | 'import'
  | 'createOptions'
  | 'create'
  | 'update'
  | 'sync'
  | 'delete'
  | 'link'
  | 'validate'
  | 'metadataLanguages'
  | 'metadataBlocks'
  | 'listDestinations'
  | 'searchDestinations'
  | 'checkDestination'
  | 'listTargets'
  | 'markTargetFailed'

export type RepositoryProviderOperations = Partial<Record<RepositoryOperation, string>>

export interface RepositoryProviderImportInput {
  kind: 'url'
  title: RepositoryDisplayText
  description: RepositoryDisplayText
  placeholder?: string
  fieldLabel?: RepositoryDisplayText
}

export interface RepositoryProviderConnection {
  /**
   * Authentication UI and credential ownership for this provider.
   *
   * `apiKey` keeps the existing RocKIT-managed secret field. `provider`
   * delegates sign-in, status, token refresh, and sign-out to provider
   * commands. `none` is intended for repositories that need no credentials.
   * When omitted, the legacy `requiresApiKey` flag determines the mode.
   */
  authentication?: 'none' | 'apiKey' | 'provider'
  /** @deprecated Use `authentication: 'apiKey'` instead. */
  requiresApiKey?: boolean
  authenticationLabel?: RepositoryDisplayText
  authenticationDescription?: RepositoryDisplayText
}

export interface RepositoryAuthenticationResult {
  authenticated: boolean
  accountLabel?: string
  expirationDate?: string
  refreshExpirationDate?: string
}

export interface RepositoryDetectionResult {
  supported: boolean
}

/** Provider-neutral location in which a repository can create a dataset. */
export interface RepositoryDestination {
  id: string
  label: string
  parentId?: string
  hasChildren?: boolean
}

export interface RepositoryDestinationListResult {
  destinations: RepositoryDestination[]
}

export interface RepositoryDestinationCheckResult {
  selectable: boolean
}

/**
 * Serializable descriptor sent by an installed repository extension.
 *
 * The operation values are VS Code/Theia command identifiers. Keeping
 * executable callbacks out of this object allows it to cross the plugin-host
 * boundary without relying on shared process memory.
 */
export interface RepositoryProviderRegistration {
  id: string
  displayName: string
  /** Higher values are probed first so specialized providers can precede generic bases. */
  detectionPriority?: number
  extensionId: string
  protocolVersion: string
  operations: RepositoryProviderOperations
  importInput?: RepositoryProviderImportInput
  connection?: RepositoryProviderConnection
}

export interface RepositoryOperationInvocation<TInput = unknown> {
  providerId: string
  operation: RepositoryOperation
  input?: TInput
}

@injectable()
export class RepositoryProviderRegistry {
  protected readonly providers = new Map<string, RepositoryProviderRegistration>()

  register(provider: RepositoryProviderRegistration): void {
    this.validate(provider)

    const existing = this.providers.get(provider.id)
    if (existing && existing.extensionId !== provider.extensionId) {
      throw new Error(
        `Repository provider '${provider.id}' is already registered by '${existing.extensionId}'.`,
      )
    }

    this.providers.set(provider.id, this.copy(provider))
  }

  unregister(providerId: string, extensionId?: string): boolean {
    const existing = this.providers.get(providerId)
    if (!existing || (extensionId && existing.extensionId !== extensionId)) {
      return false
    }
    return this.providers.delete(providerId)
  }

  get(providerId: string): RepositoryProviderRegistration | undefined {
    const provider = this.providers.get(providerId)
    return provider ? this.copy(provider) : undefined
  }

  list(): RepositoryProviderRegistration[] {
    return Array.from(this.providers.values(), (provider) => this.copy(provider))
  }

  protected validate(provider: RepositoryProviderRegistration): void {
    if (!provider || typeof provider !== 'object') {
      throw new Error('Repository provider registration must be an object.')
    }
    if (!this.isIdentifier(provider.id)) {
      throw new Error(`Invalid repository provider id '${String(provider.id)}'.`)
    }
    if (!provider.displayName?.trim()) {
      throw new Error('Repository provider display name is required.')
    }
    if (
      provider.detectionPriority !== undefined &&
      !Number.isFinite(provider.detectionPriority)
    ) {
      throw new Error(
        `Repository provider '${provider.id}' has an invalid detection priority.`,
      )
    }
    if (!this.isExtensionId(provider.extensionId)) {
      throw new Error(
        `Invalid repository provider extension id '${String(provider.extensionId)}'.`,
      )
    }
    if (provider.protocolVersion !== ROCKIT_REPOSITORY_PROVIDER_PROTOCOL_VERSION) {
      throw new Error(
        `Unsupported repository provider protocol version '${provider.protocolVersion}'. ` +
          `Expected '${ROCKIT_REPOSITORY_PROVIDER_PROTOCOL_VERSION}'.`,
      )
    }
    if (!provider.operations || typeof provider.operations !== 'object') {
      throw new Error('Repository provider operations are required.')
    }

    const operationNames: RepositoryOperation[] = [
      'authenticate',
      'authenticationStatus',
      'disconnect',
      'detect',
      'import',
      'createOptions',
      'create',
      'update',
      'sync',
      'delete',
      'link',
      'validate',
      'metadataLanguages',
      'metadataBlocks',
      'listDestinations',
      'searchDestinations',
      'checkDestination',
      'listTargets',
      'markTargetFailed',
    ]
    const supportedOperations = operationNames.filter(
      (operation) => provider.operations[operation] !== undefined,
    )
    if (supportedOperations.length === 0) {
      throw new Error(
        `Repository provider '${provider.id}' must implement at least one operation.`,
      )
    }
    for (const operation of supportedOperations) {
      if (!this.isCommandId(provider.operations[operation])) {
        throw new Error(
          `Repository provider '${provider.id}' has an invalid command for '${operation}'.`,
        )
      }
    }
    if (provider.importInput) {
      if (!provider.operations.import) {
        throw new Error(
          `Repository provider '${provider.id}' declares import input without an import operation.`,
        )
      }
      if (
        provider.importInput.kind !== 'url' ||
        !this.isDisplayText(provider.importInput.title) ||
        !this.isDisplayText(provider.importInput.description) ||
        (provider.importInput.fieldLabel !== undefined &&
          !this.isDisplayText(provider.importInput.fieldLabel))
      ) {
        throw new Error(
          `Repository provider '${provider.id}' has an invalid import input descriptor.`,
        )
      }
    }
    if (
      provider.connection &&
      (typeof provider.connection !== 'object' ||
        (provider.connection.authentication !== undefined &&
          !['none', 'apiKey', 'provider'].includes(provider.connection.authentication)) ||
        (provider.connection.requiresApiKey !== undefined &&
          typeof provider.connection.requiresApiKey !== 'boolean') ||
        (provider.connection.authenticationLabel !== undefined &&
          !this.isDisplayText(provider.connection.authenticationLabel)) ||
        (provider.connection.authenticationDescription !== undefined &&
          !this.isDisplayText(provider.connection.authenticationDescription)))
    ) {
      throw new Error(
        `Repository provider '${provider.id}' has an invalid connection descriptor.`,
      )
    }
    if (
      provider.connection?.authentication === 'provider' &&
      (!provider.operations.authenticate || !provider.operations.authenticationStatus)
    ) {
      throw new Error(
        `Repository provider '${provider.id}' uses provider-managed authentication but does not implement both 'authenticate' and 'authenticationStatus'.`,
      )
    }
    if (
      provider.connection?.authentication === 'none' &&
      provider.connection.requiresApiKey
    ) {
      throw new Error(
        `Repository provider '${provider.id}' cannot require an API key when authentication is 'none'.`,
      )
    }
  }

  protected copy(
    provider: RepositoryProviderRegistration,
  ): RepositoryProviderRegistration {
    return {
      ...provider,
      operations: { ...provider.operations },
      importInput: provider.importInput ? {
        ...provider.importInput,
        title: this.copyText(provider.importInput.title),
        description: this.copyText(provider.importInput.description),
        fieldLabel: provider.importInput.fieldLabel
          ? this.copyText(provider.importInput.fieldLabel) : undefined,
      } : undefined,
      connection: provider.connection ? {
        ...provider.connection,
        authenticationLabel: provider.connection.authenticationLabel
          ? this.copyText(provider.connection.authenticationLabel) : undefined,
        authenticationDescription: provider.connection.authenticationDescription
          ? this.copyText(provider.connection.authenticationDescription) : undefined,
      } : undefined,
    }
  }

  protected isIdentifier(value: unknown): value is string {
    return typeof value === 'string' && /^[a-z0-9][a-z0-9.-]*$/.test(value)
  }

  protected isExtensionId(value: unknown): value is string {
    return (
      typeof value === 'string' && /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/i.test(value)
    )
  }

  protected isCommandId(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0 && value.includes('.')
  }

  protected isDisplayText(value: unknown): value is RepositoryDisplayText {
    return typeof value === 'string'
      ? value.trim().length > 0
      : !!value && typeof value === 'object' &&
        typeof (value as RepositoryLocalizedText).key === 'string' &&
        (value as RepositoryLocalizedText).key.startsWith('rockit/') &&
        typeof (value as RepositoryLocalizedText).defaultValue === 'string' &&
        (value as RepositoryLocalizedText).defaultValue.trim().length > 0 &&
        ((value as RepositoryLocalizedText).args === undefined ||
          (Array.isArray((value as RepositoryLocalizedText).args) &&
            (value as RepositoryLocalizedText).args!.every(argument =>
              typeof argument === 'string' || typeof argument === 'number')))
  }

  protected copyText(value: RepositoryDisplayText): RepositoryDisplayText {
    return typeof value === 'string' ? value : {
      ...value,
      args: value.args ? [...value.args] : undefined,
    }
  }
}
