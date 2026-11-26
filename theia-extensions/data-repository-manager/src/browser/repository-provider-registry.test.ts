// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import {
  localizeRepositoryText,
  RepositoryProviderRegistration,
  RepositoryProviderRegistry,
  ROCKIT_REPOSITORY_PROVIDER_PROTOCOL_VERSION,
} from './repository-provider-registry'
import { nls } from '@theia/core/lib/common/nls'

const testProvider = (): RepositoryProviderRegistration => ({
  id: 'test-repository',
  displayName: 'Test Repository',
  extensionId: 'rockit.test-repository-provider',
  protocolVersion: ROCKIT_REPOSITORY_PROVIDER_PROTOCOL_VERSION,
  operations: {
    create: 'rockit.testRepository.create',
  },
})

describe('RepositoryProviderRegistry', () => {
  it('resolves provider localization keys through RocKIT NLS with arguments', () => {
    const localize = jest.spyOn(nls, 'localize').mockImplementation(
      (key, fallback, ...args) => `${key}|${fallback}|${args.join(',')}`,
    )
    try {
      expect(localizeRepositoryText({
        key: 'rockit/dataRepository/example',
        defaultValue: 'Uploading {0}...',
        args: ['file.txt'],
      })).toBe('rockit/dataRepository/example|Uploading {0}...|file.txt')
    } finally {
      localize.mockRestore()
    }
  })

  it('registers and lists a provider without exposing mutable internal state', () => {
    const registry = new RepositoryProviderRegistry()
    const provider = testProvider()

    registry.register(provider)
    provider.operations.create = 'changed.command'

    expect(registry.list()).toEqual([testProvider()])
  })

  it('allows the owning extension to replace its registration', () => {
    const registry = new RepositoryProviderRegistry()
    registry.register(testProvider())

    registry.register({
      ...testProvider(),
      displayName: 'Updated Test Repository',
      operations: { import: 'rockit.testRepository.import' },
    })

    expect(registry.get('test-repository')).toEqual({
      ...testProvider(),
      displayName: 'Updated Test Repository',
      operations: { import: 'rockit.testRepository.import' },
    })
  })

  it('copies and validates a provider-defined import input descriptor', () => {
    const registry = new RepositoryProviderRegistry()
    const provider: RepositoryProviderRegistration = {
      ...testProvider(),
      operations: { import: 'rockit.testRepository.import' },
      importInput: {
        kind: 'url',
        title: 'Import Test Record',
        description: 'Enter a test record URL.',
        placeholder: 'https://example.org/records/123',
        fieldLabel: 'Record URL',
      },
      connection: { authentication: 'apiKey', requiresApiKey: true },
    }

    registry.register(provider)
    provider.importInput!.title = 'Changed title'
    provider.connection!.requiresApiKey = false

    expect(registry.get('test-repository')?.importInput?.title).toBe(
      'Import Test Record',
    )
    expect(registry.get('test-repository')?.connection?.requiresApiKey).toBe(true)
    expect(registry.get('test-repository')?.connection?.authentication).toBe('apiKey')
  })

  it('accepts provider-managed authentication with authentication commands', () => {
    const registry = new RepositoryProviderRegistry()
    registry.register({
      ...testProvider(),
      operations: {
        validate: 'rockit.testRepository.validate',
        authenticate: 'rockit.testRepository.authenticate',
        authenticationStatus: 'rockit.testRepository.authenticationStatus',
        disconnect: 'rockit.testRepository.disconnect',
      },
      connection: {
        authentication: 'provider',
        authenticationLabel: 'Test account',
        authenticationDescription: 'Sign in through the test identity provider.',
      },
    })

    expect(registry.get('test-repository')?.connection).toEqual({
      authentication: 'provider',
      authenticationLabel: 'Test account',
      authenticationDescription: 'Sign in through the test identity provider.',
    })
  })

  it('requires provider-managed authentication commands', () => {
    const registry = new RepositoryProviderRegistry()

    expect(() => registry.register({
      ...testProvider(),
      connection: { authentication: 'provider' },
    })).toThrow("does not implement both 'authenticate' and 'authenticationStatus'")
  })

  it('rejects import input descriptors without a matching import operation', () => {
    const registry = new RepositoryProviderRegistry()

    expect(() =>
      registry.register({
        ...testProvider(),
        importInput: {
          kind: 'url',
          title: 'Import Test Record',
          description: 'Enter a test record URL.',
        },
      }),
    ).toThrow('declares import input without an import operation')
  })

  it('rejects a conflicting provider id from another extension', () => {
    const registry = new RepositoryProviderRegistry()
    registry.register(testProvider())

    expect(() =>
      registry.register({
        ...testProvider(),
        extensionId: 'example.other-extension',
      }),
    ).toThrow("already registered by 'rockit.test-repository-provider'")
  })

  it('rejects unsupported protocol versions and empty operation sets', () => {
    const registry = new RepositoryProviderRegistry()

    expect(() =>
      registry.register({
        ...testProvider(),
        protocolVersion: '2.0',
      }),
    ).toThrow("Unsupported repository provider protocol version '2.0'")

    expect(() =>
      registry.register({
        ...testProvider(),
        operations: {},
      }),
    ).toThrow('must implement at least one operation')
  })

  it('rejects a non-finite detection priority', () => {
    const registry = new RepositoryProviderRegistry()

    expect(() =>
      registry.register({
        ...testProvider(),
        detectionPriority: Number.POSITIVE_INFINITY,
      }),
    ).toThrow("Repository provider 'test-repository' has an invalid detection priority.")
  })

  it('only allows the owning extension to unregister a provider', () => {
    const registry = new RepositoryProviderRegistry()
    registry.register(testProvider())

    expect(registry.unregister('test-repository', 'example.other-extension')).toBe(false)
    expect(
      registry.unregister('test-repository', 'rockit.test-repository-provider'),
    ).toBe(true)
    expect(registry.list()).toEqual([])
  })
})
