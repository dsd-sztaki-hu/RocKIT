// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import {
  isSameRemoteResource,
  RemoteResourceIdentity,
} from '../src/common/remote-resource-identity'
import {
  isRemoteStorageProviderError,
  RemoteStorageChangesReport,
  RemoteStorageOperationInvocation,
  RemoteStorageOperationResponse,
  RemoteStorageProviderCapabilities,
  RemoteStorageProviderCommands,
  RemoteStorageProviderErrorCodes,
  RemoteStorageProviderOperations,
  RemoteStorageProviderRegistration,
  RemoteStorageProviderRegistrationMessage,
  RemoteStorageProviderUnregistrationMessage,
  ROCKIT_REMOTE_STORAGE_PROVIDER_PROTOCOL_VERSION,
} from '../src/common/remote-storage-provider-protocol'

const registration = (): RemoteStorageProviderRegistration => ({
  id: 'test-storage',
  displayName: 'Test Storage',
  extensionId: 'rockit.test-storage-provider',
  protocolVersion: ROCKIT_REMOTE_STORAGE_PROVIDER_PROTOCOL_VERSION,
  schemes: ['test-storage'],
  capabilities: [
    RemoteStorageProviderCapabilities.AUTHENTICATION,
    RemoteStorageProviderCapabilities.ACCOUNT_SWITCHING,
    RemoteStorageProviderCapabilities.ROOT_SELECTION,
    RemoteStorageProviderCapabilities.FILESYSTEM_READ,
    RemoteStorageProviderCapabilities.FILESYSTEM_WRITE,
    RemoteStorageProviderCapabilities.STABLE_RESOURCE_IDENTITIES,
    RemoteStorageProviderCapabilities.RESOURCE_REVISIONS,
    RemoteStorageProviderCapabilities.INCREMENTAL_CHANGES,
    RemoteStorageProviderCapabilities.MANUAL_REFRESH,
    RemoteStorageProviderCapabilities.EXPECTED_REVISION_WRITES,
  ],
  operations: {
    connect: 'rockit.testStorage.connect',
    disconnect: 'rockit.testStorage.disconnect',
    getConnectionStatus: 'rockit.testStorage.getConnectionStatus',
    selectRoot: 'rockit.testStorage.selectRoot',
    resolveResource: 'rockit.testStorage.resolveResource',
    getChanges: 'rockit.testStorage.getChanges',
    refresh: 'rockit.testStorage.refresh',
    writeFile: 'rockit.testStorage.writeFile',
  },
})

describe('remote-storage provider protocol 1.0', () => {
  test('publishes stable and unique host command identifiers', () => {
    expect(ROCKIT_REMOTE_STORAGE_PROVIDER_PROTOCOL_VERSION).toBe('1.0')
    expect(RemoteStorageProviderCommands).toEqual({
      REGISTER: 'rockit.remoteStorage.registerProvider',
      UNREGISTER: 'rockit.remoteStorage.unregisterProvider',
      LIST: 'rockit.remoteStorage.listProviders',
      EXECUTE: 'rockit.remoteStorage.executeOperation',
      REPORT_CONNECTION_STATUS: 'rockit.remoteStorage.reportConnectionStatus',
      REPORT_CHANGES: 'rockit.remoteStorage.reportChanges',
    })
    const commandIds = Object.values(RemoteStorageProviderCommands)
    expect(new Set(commandIds).size).toBe(commandIds.length)
  })

  test('defines command-backed operations for every protocol concern', () => {
    expect(Object.values(RemoteStorageProviderOperations)).toEqual([
      'connect',
      'disconnect',
      'getConnectionStatus',
      'selectRoot',
      'resolveResource',
      'getChanges',
      'refresh',
      'writeFile',
    ])

    const provider = registration()
    for (const operation of Object.values(RemoteStorageProviderOperations)) {
      expect(provider.operations[operation]).toMatch(/^rockit\.testStorage\./)
    }
  })

  test('round-trips registration and unregistration messages as JSON', () => {
    const registerMessage: RemoteStorageProviderRegistrationMessage = {
      provider: registration(),
    }
    const unregisterMessage: RemoteStorageProviderUnregistrationMessage = {
      providerId: 'test-storage',
      extensionId: 'rockit.test-storage-provider',
    }

    expect(JSON.parse(JSON.stringify(registerMessage))).toEqual(registerMessage)
    expect(JSON.parse(JSON.stringify(unregisterMessage))).toEqual(unregisterMessage)
  })

  test('uses opaque expected revisions and base64 content for safe writes', () => {
    const invocation: RemoteStorageOperationInvocation<'writeFile'> = {
      providerId: 'test-storage',
      operation: 'writeFile',
      input: {
        resource: {
          providerId: 'test-storage',
          accountId: 'account-1',
          rootId: 'root-1',
          fileId: 'file-1',
        },
        expectedRevision: 'opaque-revision-7',
        contentBase64: Buffer.from('new content').toString('base64'),
      },
    }
    const response: RemoteStorageOperationResponse<'writeFile'> = {
      ok: true,
      value: {
        identity: {
          providerId: 'test-storage',
          accountId: 'account-1',
          rootId: 'root-1',
          fileId: 'file-1',
          revision: 'opaque-revision-8',
          path: '/metadata.json',
        },
      },
    }

    expect(JSON.parse(JSON.stringify({ invocation, response }))).toEqual({
      invocation,
      response,
    })
  })

  test('reports incremental moves without changing stable resource identity', () => {
    const before: RemoteResourceIdentity = {
      providerId: 'test-storage',
      accountId: 'account-1',
      rootId: 'root-1',
      fileId: 'file-1',
      revision: '7',
      path: '/old/metadata.json',
    }
    const after: RemoteResourceIdentity = {
      ...before,
      revision: '8',
      path: '/new/metadata.json',
    }
    const report: RemoteStorageChangesReport = {
      providerId: 'test-storage',
      root: {
        providerId: 'test-storage',
        accountId: 'account-1',
        rootId: 'root-1',
      },
      page: {
        changes: [
          {
            kind: 'moved',
            identity: after,
            resourceKind: 'file',
            previousPath: before.path,
            previousRevision: before.revision,
          },
        ],
        nextCursor: 'opaque-cursor-2',
        checkedAt: 1_794_398_400_000,
      },
    }

    expect(isSameRemoteResource(before, report.page.changes[0].identity)).toBe(true)
    expect(JSON.parse(JSON.stringify(report))).toEqual(report)
  })

  test('recognizes serializable provider errors and rejects malformed values', () => {
    const error = {
      type: 'remote-storage-provider-error' as const,
      code: RemoteStorageProviderErrorCodes.REVISION_MISMATCH,
      message: 'The resource changed remotely.',
      providerId: 'test-storage',
      operation: 'writeFile' as const,
      retryable: true,
      details: {
        expectedRevision: '7',
        actualRevision: '8',
      },
    }

    expect(isRemoteStorageProviderError(error)).toBe(true)
    expect(isRemoteStorageProviderError(JSON.parse(JSON.stringify(error)))).toBe(true)
    expect(
      isRemoteStorageProviderError({
        ...error,
        code: 'provider-invented-error',
      }),
    ).toBe(false)
    expect(isRemoteStorageProviderError(new Error(error.message))).toBe(false)
  })
})
