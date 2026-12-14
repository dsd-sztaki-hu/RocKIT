// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { expect } from 'chai'
import { buildRoCrateEntityPathIndex, hasRoCrateEntityPath } from './ro-crate-path-index'

describe('RO-Crate entity path index', () => {
  it('keeps local paths when the crate also contains remote entity IDs', () => {
    const index = buildRoCrateEntityPathIndex({
      '@graph': [
        { '@id': './', '@type': 'Dataset' },
        { '@id': 'data/local.csv', '@type': 'File' },
        { '@id': 'https://example.org/remote.csv', '@type': 'File' },
        { '@id': 'file:///home/user/crate/external.csv', '@type': 'File' },
      ],
    })

    expect([...index.files]).to.deep.equal(['data/local.csv'])
    expect([...index.directories]).to.deep.equal([])
  })

  it('returns an empty index when a crate has no supported local entity IDs', () => {
    const index = buildRoCrateEntityPathIndex({
      '@graph': [{ '@id': 'https://example.org/remote.csv', '@type': 'File' }],
    })

    expect(index.files.size).to.equal(0)
    expect(index.directories.size).to.equal(0)
  })

  it('distinguishes files with the same basename by their workspace-relative path', () => {
    const index = buildRoCrateEntityPathIndex({
      '@graph': [
        {
          '@id': 'measurements/results.csv',
          '@type': 'File',
          name: 'results.csv',
        },
      ],
    })

    expect(hasRoCrateEntityPath(index, 'measurements/results.csv')).to.equal(true)
    expect(hasRoCrateEntityPath(index, 'analysis/results.csv')).to.equal(false)
  })

  it('recognizes a described file from its @id without requiring a name', () => {
    const index = buildRoCrateEntityPathIndex({
      '@graph': [{ '@id': './data/results.csv', '@type': 'File' }],
    })

    expect(hasRoCrateEntityPath(index, 'data/results.csv')).to.equal(true)
  })
})
