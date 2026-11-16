// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { RemoteWorkspaceProviderRegistry } from '../src/browser/remote-workspace-provider-registry'

const TestRemoteWorkspaceProvider = {
  id: 'test-provider',
  label: 'Test Provider',
  scheme: 'testremote',
  workspaceUriFromHash: (hash: string) => {
    const value = decodeURI(hash.substring(1))
    return value.startsWith('testremote:') ? value : undefined
  },
}

describe('RemoteWorkspaceProviderRegistry', () => {
  test('resolves registered schemes and remembers them after disposal', () => {
    const registry = new RemoteWorkspaceProviderRegistry()
    const registration = registry.register(TestRemoteWorkspaceProvider)
    const workspace = 'testremote://storage/1AbC/Dataset'

    expect(registry.get('TESTREMOTE')?.id).toBe('test-provider')
    expect(registry.workspaceUriFromHash(`#${encodeURI(workspace)}`)).toBe(workspace)

    registration.dispose()

    expect(registry.get('testremote')).toBeUndefined()
    expect(registry.getKnown('testremote')?.label).toBe('Test Provider')
    expect(registry.workspaceUriFromHash(`#${encodeURI(workspace)}`)).toBe(workspace)
  })

  test('rejects malformed and conflicting registrations', () => {
    const registry = new RemoteWorkspaceProviderRegistry()
    registry.register(TestRemoteWorkspaceProvider)

    expect(() => registry.register(TestRemoteWorkspaceProvider)).toThrow(
      "Remote workspace provider 'test-provider' is already registered.",
    )
    expect(() =>
      registry.register({
        id: 'other-provider',
        label: 'Other provider',
        scheme: 'testremote',
      }),
    ).toThrow("Remote workspace scheme 'testremote' is already owned by 'test-provider'.")
    expect(() =>
      registry.register({ id: 'Invalid ID', label: 'Invalid', scheme: 'invalid' }),
    ).toThrow("Invalid remote workspace provider id 'Invalid ID'.")
  })

  test('restores a provider descriptor after restart without activating it', async () => {
    const stored = new Map<string, string>()
    const storage = {
      getItem: jest.fn((key: string) => stored.get(key) ?? null),
      setItem: jest.fn((key: string, value: string) => {
        stored.set(key, value)
      }),
    }
    const first = new RemoteWorkspaceProviderRegistry()
    Object.assign(first, { browserStorage: storage })
    ;(first as unknown as { init(): void }).init()
    first.register(TestRemoteWorkspaceProvider)

    const restored = new RemoteWorkspaceProviderRegistry()
    Object.assign(restored, { browserStorage: storage })
    ;(restored as unknown as { init(): void }).init()
    await restored.ready
    const workspace = 'testremote://storage/1AbC/Dataset'

    expect(restored.get('testremote')).toBeUndefined()
    expect(restored.getKnown('testremote')).toEqual({
      id: 'test-provider',
      label: 'Test Provider',
      scheme: 'testremote',
    })
    expect(restored.workspaceUriFromHash(`#${encodeURI(workspace)}`)).toBe(workspace)
  })

  test('ignores malformed persisted provider descriptors', async () => {
    const registry = new RemoteWorkspaceProviderRegistry()
    Object.assign(registry, {
      browserStorage: {
        getItem: () =>
          JSON.stringify([
            { id: 'Invalid ID', label: 'Invalid', scheme: 'broken' },
            { id: 'test-provider', label: 'Test Provider', scheme: 'testremote' },
          ]),
        setItem: () => undefined,
      },
    })
    ;(registry as unknown as { init(): void }).init()
    await registry.ready

    expect(registry.getKnown('broken')).toBeUndefined()
    expect(registry.getKnown('testremote')?.id).toBe('test-provider')
  })
})
