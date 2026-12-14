// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import {
  CommandContribution,
  CommandRegistry,
  CommandService,
} from '@theia/core/lib/common'
import { inject, injectable } from '@theia/core/shared/inversify'
import {
  isRemoteStorageProviderError,
  RemoteStorageChangesReport,
  RemoteStorageConnectionStatusReport,
  RemoteStorageOperationInvocation,
  RemoteStorageOperationResult,
  RemoteStorageProviderCommands,
  RemoteStorageProviderError,
  RemoteStorageProviderErrorCode,
  RemoteStorageProviderErrorCodes,
  RemoteStorageProviderOperation,
  RemoteStorageProviderOperations,
  RemoteStorageProviderRegistrationMessage,
  RemoteStorageProviderUnregistrationMessage,
} from '../common/remote-storage-provider-protocol'
import { RemoteStorageProviderRegistry } from './remote-storage-provider-registry'

const KNOWN_OPERATIONS = new Set<string>(Object.values(RemoteStorageProviderOperations))

/** Registers host commands and dispatches operations to provider-owned commands. */
@injectable()
export class RemoteStorageProviderCommandBridge implements CommandContribution {
  constructor(
    @inject(RemoteStorageProviderRegistry)
    protected readonly registry: RemoteStorageProviderRegistry,
    @inject(CommandService)
    protected readonly commandService: CommandService,
  ) {}

  registerCommands(commands: CommandRegistry): void {
    commands.registerCommand(
      { id: RemoteStorageProviderCommands.REGISTER },
      {
        execute: (message: RemoteStorageProviderRegistrationMessage) =>
          this.registry.register(message),
      },
    )
    commands.registerCommand(
      { id: RemoteStorageProviderCommands.UNREGISTER },
      {
        execute: (message: RemoteStorageProviderUnregistrationMessage) =>
          this.registry.unregister(message),
      },
    )
    commands.registerCommand(
      { id: RemoteStorageProviderCommands.LIST },
      { execute: () => this.registry.list() },
    )
    commands.registerCommand(
      { id: RemoteStorageProviderCommands.EXECUTE },
      {
        execute: (invocation: RemoteStorageOperationInvocation) =>
          this.execute(invocation),
      },
    )
    commands.registerCommand(
      { id: RemoteStorageProviderCommands.REPORT_CONNECTION_STATUS },
      {
        execute: (report: RemoteStorageConnectionStatusReport) =>
          this.registry.reportConnectionStatus(report),
      },
    )
    commands.registerCommand(
      { id: RemoteStorageProviderCommands.REPORT_CHANGES },
      {
        execute: (report: RemoteStorageChangesReport) =>
          this.registry.reportChanges(report),
      },
    )
  }

  async execute(
    invocation: RemoteStorageOperationInvocation,
  ): Promise<RemoteStorageOperationResult<unknown>> {
    if (!invocation || typeof invocation !== 'object') {
      return this.failure(
        RemoteStorageProviderErrorCodes.INVALID_REQUEST,
        'Remote storage operation invocation must be an object.',
      )
    }
    const providerId =
      typeof invocation.providerId === 'string' ? invocation.providerId : undefined
    const operation =
      typeof invocation.operation === 'string' &&
      KNOWN_OPERATIONS.has(invocation.operation)
        ? (invocation.operation as RemoteStorageProviderOperation)
        : undefined
    if (!providerId || !operation || !('input' in invocation)) {
      return this.failure(
        RemoteStorageProviderErrorCodes.INVALID_REQUEST,
        'Remote storage operation invocation is incomplete.',
        providerId,
        operation,
      )
    }

    const provider = this.registry.get(providerId)
    if (!provider) {
      return this.failure(
        RemoteStorageProviderErrorCodes.PROVIDER_UNAVAILABLE,
        `Remote storage provider '${providerId}' is not registered.`,
        providerId,
        operation,
      )
    }
    const scopeError = this.validateInputProviderScope(
      providerId,
      operation,
      invocation.input,
    )
    if (scopeError) {
      return this.failure(
        RemoteStorageProviderErrorCodes.INVALID_REQUEST,
        scopeError,
        providerId,
        operation,
      )
    }

    const commandId = provider.operations[operation]
    if (!commandId) {
      return this.failure(
        RemoteStorageProviderErrorCodes.UNSUPPORTED,
        `Remote storage provider '${providerId}' does not support '${operation}'.`,
        providerId,
        operation,
      )
    }

    try {
      const result = await this.commandService.executeCommand<unknown>(
        commandId,
        invocation.input,
      )
      return this.normalizeResult(result, providerId, operation)
    } catch (error) {
      if (isRemoteStorageProviderError(error)) {
        return {
          ok: false,
          error: this.withContext(error, providerId, operation),
        }
      }
      return this.failure(
        RemoteStorageProviderErrorCodes.INTERNAL,
        error instanceof Error ? error.message : String(error),
        providerId,
        operation,
      )
    }
  }

  protected normalizeResult(
    result: unknown,
    providerId: string,
    operation: RemoteStorageProviderOperation,
  ): RemoteStorageOperationResult<unknown> {
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      return this.invalidResult(providerId, operation)
    }
    const candidate = result as {
      ok?: unknown
      value?: unknown
      error?: unknown
    }
    if (candidate.ok === true && 'value' in candidate) {
      return this.copy({ ok: true, value: candidate.value })
    }
    if (candidate.ok === false && isRemoteStorageProviderError(candidate.error)) {
      if (
        (candidate.error.providerId && candidate.error.providerId !== providerId) ||
        (candidate.error.operation && candidate.error.operation !== operation)
      ) {
        return this.invalidResult(providerId, operation)
      }
      return {
        ok: false,
        error: this.withContext(candidate.error, providerId, operation),
      }
    }
    return this.invalidResult(providerId, operation)
  }

  protected validateInputProviderScope(
    providerId: string,
    operation: RemoteStorageProviderOperation,
    input: unknown,
  ): string | undefined {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return `Remote storage operation '${operation}' requires an object input.`
    }
    const candidate = input as {
      root?: { providerId?: unknown }
      resource?: { providerId?: unknown }
    }
    const nestedProviderId = candidate.root?.providerId ?? candidate.resource?.providerId
    if (nestedProviderId !== undefined && nestedProviderId !== providerId) {
      return `Remote storage operation '${operation}' cannot access provider '${String(nestedProviderId)}'.`
    }
    return undefined
  }

  protected invalidResult(
    providerId: string,
    operation: RemoteStorageProviderOperation,
  ): RemoteStorageOperationResult<never> {
    return this.failure(
      RemoteStorageProviderErrorCodes.INTERNAL,
      `Remote storage provider '${providerId}' returned an invalid '${operation}' result.`,
      providerId,
      operation,
    )
  }

  protected failure(
    code: RemoteStorageProviderErrorCode,
    message: string,
    providerId?: string,
    operation?: RemoteStorageProviderOperation,
  ): RemoteStorageOperationResult<never> {
    return {
      ok: false,
      error: {
        type: 'remote-storage-provider-error',
        code,
        message,
        providerId,
        operation,
      },
    }
  }

  protected withContext(
    error: RemoteStorageProviderError,
    providerId: string,
    operation: RemoteStorageProviderOperation,
  ): RemoteStorageProviderError {
    return this.copy({
      ...error,
      providerId: error.providerId ?? providerId,
      operation: error.operation ?? operation,
    })
  }

  protected copy<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T
  }
}
