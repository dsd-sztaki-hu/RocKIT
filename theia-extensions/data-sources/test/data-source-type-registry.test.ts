// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { DataSourceTypeRegistry } from '../src/browser/data-source-type-registry'

describe('DataSourceTypeRegistry', () => {
  test('orders registered source types and removes disposed registrations', () => {
    const registry = new DataSourceTypeRegistry()
    const addLocal = jest.fn(async () => undefined)
    const addRemote = jest.fn(async () => undefined)

    registry.register({
      id: 'remote',
      label: 'Remote storage',
      order: 100,
      add: addRemote,
    })
    const localRegistration = registry.register({
      id: 'local',
      label: 'Local folder',
      order: 0,
      add: addLocal,
    })

    expect(registry.getAll().map(({ id }) => id)).toEqual(['local', 'remote'])
    expect(registry.get('local')?.add).toBe(addLocal)

    localRegistration.dispose()

    expect(registry.get('local')).toBeUndefined()
    expect(registry.getAll().map(({ id }) => id)).toEqual(['remote'])
  })

  test('rejects malformed and duplicate registrations', () => {
    const registry = new DataSourceTypeRegistry()
    const registration = {
      id: 'remote-storage',
      label: 'Remote storage',
      add: async () => undefined,
    }

    registry.register(registration)

    expect(() => registry.register(registration)).toThrow(
      "Data source type 'remote-storage' is already registered.",
    )
    expect(() =>
      registry.register({
        id: 'Invalid ID',
        label: 'Invalid',
        add: async () => undefined,
      }),
    ).toThrow("Invalid data source type id 'Invalid ID'.")
  })
})
