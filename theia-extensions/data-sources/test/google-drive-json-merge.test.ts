// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { mergeGoogleDriveJson } from '../src/common/google-drive-json-merge'

describe('mergeGoogleDriveJson', () => {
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

    expect(mergeGoogleDriveJson(base, local, remote)).toEqual({
      status: 'merged',
      value: {
        '@graph': [
          { '@id': './', name: 'Local name', description: 'Drive edit' },
        ],
      },
      localChangeCount: 1,
      remoteChangeCount: 1,
    })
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

    const result = mergeGoogleDriveJson(base, local, remote)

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

    expect(mergeGoogleDriveJson(base, local, remote)).toEqual({
      status: 'conflict',
      conflictingPaths: ['/@graph[@id="./"]/name'],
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

    expect(mergeGoogleDriveJson(base, local, remote)).toEqual({
      status: 'conflict',
      conflictingPaths: ['/@graph[@id="data.csv"]'],
    })
  })
})
