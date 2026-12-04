// Copyright (C) 2026 SZTAKI. SPDX-License-Identifier: Apache-2.0
import { findDuplicateRoCrateIds } from '../src/common/duplicate-ro-crate-ids'

describe('duplicate RO-Crate entity IDs', () => {
  it('lists every conflicting graph entry without changing the crate', () => {
    const crate = {
      '@graph': [
        { '@id': './', name: './', creator: { '@id': '#person' } },
        { '@id': '#person', name: 'Entity A', '@type': 'Person' },
        { '@id': '#person', name: 'Entity B', '@type': ['Organization', 'Thing'] },
        { '@id': '#person', name: 'Entity C' },
        { '@id': './', name: 'Other root' },
      ],
    }
    const before = JSON.stringify(crate)
    expect(findDuplicateRoCrateIds(crate)).toEqual([
      {
        id: './',
        entries: [
          { graphIndex: 0, name: './', type: '' },
          { graphIndex: 4, name: 'Other root', type: '' },
        ],
      },
      {
        id: '#person',
        entries: [
          { graphIndex: 1, name: 'Entity A', type: 'Person' },
          { graphIndex: 2, name: 'Entity B', type: 'Organization, Thing' },
          { graphIndex: 3, name: 'Entity C', type: '' },
        ],
      },
    ])
    expect(JSON.stringify(crate)).toBe(before)
  })

  it('does not count references as duplicate entity definitions', () => {
    expect(
      findDuplicateRoCrateIds({
        '@graph': [
          { '@id': './', author: [{ '@id': '#a' }, { '@id': '#a' }] },
          { '@id': '#a', name: 'A' },
          null,
          {},
          { '@id': 1 },
        ],
      }),
    ).toEqual([])
  })

  it('also detects identical repeated definitions', () => {
    const entity = { '@id': '#a', name: 'A' }
    expect(findDuplicateRoCrateIds({ '@graph': [entity, entity] })).toHaveLength(1)
    expect(findDuplicateRoCrateIds({})).toEqual([])
  })
})
