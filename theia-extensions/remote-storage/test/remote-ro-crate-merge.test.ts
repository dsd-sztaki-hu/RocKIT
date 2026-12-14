// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { mergeRemoteRoCrate } from '../src/common/remote-ro-crate-merge'

describe('mergeRemoteRoCrate', () => {
  test('combines non-overlapping changes within the same RO-Crate entity', () => {
    const base = {
      '@graph': [{ '@id': './', name: 'Dataset', description: 'Original' }],
    }
    const local = {
      '@graph': [{ '@id': './', name: 'Local name', description: 'Original' }],
    }
    const remote = {
      '@graph': [{ '@id': './', name: 'Dataset', description: 'Drive edit' }],
    }

    const result = mergeRemoteRoCrate(base, local, remote)
    expect(result).toMatchObject({
      status: 'merged',
      value: {
        '@graph': [{ '@id': './', name: 'Local name', description: 'Drive edit' }],
      },
      localChangeCount: 1,
      remoteChangeCount: 1,
    })
    expect(result.changes).toEqual([
      expect.objectContaining({
        path: '/@graph[@id="./"]/description',
        entityId: './',
        property: 'description',
        source: 'remote',
        baseValue: 'Original',
        remoteValue: 'Drive edit',
        resultValue: 'Drive edit',
      }),
      expect.objectContaining({
        path: '/@graph[@id="./"]/name',
        entityId: './',
        property: 'name',
        source: 'local',
        baseValue: 'Dataset',
        localValue: 'Local name',
        resultValue: 'Local name',
      }),
    ])
  })

  test('preserves entities independently added on both sides', () => {
    const base = { '@graph': [{ '@id': './', name: 'Dataset' }] }
    const local = {
      '@graph': [
        { '@id': './', name: 'Dataset' },
        { '@id': 'local.csv', name: 'Local file' },
      ],
    }
    const remote = {
      '@graph': [
        { '@id': './', name: 'Dataset' },
        { '@id': 'remote.csv', name: 'Remote file' },
      ],
    }

    const result = mergeRemoteRoCrate(base, local, remote)

    expect(result.status).toBe('merged')
    if (result.status === 'merged') {
      expect(result.value).toEqual({
        '@graph': [
          { '@id': './', name: 'Dataset' },
          { '@id': 'local.csv', name: 'Local file' },
          { '@id': 'remote.csv', name: 'Remote file' },
        ],
      })
    }
  })

  test('reports the JSON path when both sides change the same field', () => {
    const base = { '@graph': [{ '@id': './', name: 'Dataset' }] }
    const local = { '@graph': [{ '@id': './', name: 'Local name' }] }
    const remote = { '@graph': [{ '@id': './', name: 'Drive name' }] }

    const result = mergeRemoteRoCrate(base, local, remote)
    expect(result).toMatchObject({
      status: 'conflict',
      conflictingPaths: ['/@graph[@id="./"]/name'],
    })
    expect(result.changes).toEqual([
      expect.objectContaining({
        path: '/@graph[@id="./"]/name',
        source: 'conflict',
        localValue: 'Local name',
        remoteValue: 'Drive name',
      }),
    ])

    expect(
      mergeRemoteRoCrate(base, local, remote, {
        '/@graph[@id="./"]/name': { source: 'local' },
      }),
    ).toMatchObject({
      status: 'merged',
      value: { '@graph': [{ '@id': './', name: 'Local name' }] },
    })
    expect(
      mergeRemoteRoCrate(base, local, remote, {
        '/@graph[@id="./"]/name': { source: 'remote' },
      }),
    ).toMatchObject({
      status: 'merged',
      value: { '@graph': [{ '@id': './', name: 'Drive name' }] },
    })
  })

  test('does not guess when an entity is deleted on one side and edited on the other', () => {
    const base = {
      '@graph': [
        { '@id': './', name: 'Dataset' },
        { '@id': 'data.csv', name: 'Data' },
      ],
    }
    const local = { '@graph': [{ '@id': './', name: 'Dataset' }] }
    const remote = {
      '@graph': [
        { '@id': './', name: 'Dataset' },
        { '@id': 'data.csv', name: 'Renamed data' },
      ],
    }

    const result = mergeRemoteRoCrate(base, local, remote)
    expect(result).toMatchObject({
      status: 'conflict',
      conflictingPaths: ['/@graph[@id="data.csv"]'],
    })
    expect(result.changes).toContainEqual(
      expect.objectContaining({
        path: '/@graph[@id="data.csv"]',
        source: 'conflict',
        localValue: undefined,
        remoteValue: { '@id': 'data.csv', name: 'Renamed data' },
      }),
    )
  })

  test('accepts a custom item-level resolution for conflicting lists', () => {
    const base = { '@graph': [{ '@id': './', keywords: ['base'] }] }
    const local = { '@graph': [{ '@id': './', keywords: ['base', 'local'] }] }
    const remote = { '@graph': [{ '@id': './', keywords: ['base', 'remote'] }] }

    expect(
      mergeRemoteRoCrate(base, local, remote, {
        '/@graph[@id="./"]/keywords': {
          source: 'custom',
          value: ['base', 'local', 'remote'],
        },
      }),
    ).toMatchObject({
      status: 'merged',
      value: {
        '@graph': [
          {
            '@id': './',
            keywords: ['base', 'local', 'remote'],
          },
        ],
      },
    })
  })
})
