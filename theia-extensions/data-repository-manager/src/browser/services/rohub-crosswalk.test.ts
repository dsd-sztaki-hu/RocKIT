// Copyright (C) 2026 SZTAKI. SPDX-License-Identifier: Apache-2.0

import { buildRohubAnnotation } from './rohub-crosswalk'
import arpRohubCrosswalk = require('../crosswalks/arp-rohub-crosswalk.json')

const graph = (body: Record<string, unknown>) =>
  body['@graph'] as Array<Record<string, unknown>>

describe('ROHub annotation crosswalk', () => {
  it('passes Schema.org metadata through without a semantic crosswalk', () => {
    const crate = { '@context': 'https://schema.org', '@graph': [{
      '@id': './', '@type': 'Dataset', name: 'Native title', keywords: ['one', 'two'],
      author: { '@id': '#person' },
    }, { '@id': '#person', '@type': 'Person', name: 'Ada' }] }
    const result = buildRohubAnnotation(crate)
    expect(graph(result.annotationBody)).toEqual(crate['@graph'])
    expect(result.mappedRuleIds).toEqual([])
  })

  it('adds reviewed Schema.org statements and preserves unmatched ARP statements', () => {
    const crate = {
      '@context': ['https://w3id.org/ro/crate/1.1/context', {
        title: 'http://purl.org/dc/terms/title',
        author: 'http://purl.org/dc/terms/creator',
        authorName: 'https://dataverse.org/schema/citation/authorName',
        keyword: 'https://dataverse.org/schema/citation/keyword',
        keywordValue: 'https://dataverse.org/schema/citation/keywordValue',
        localOnly: 'https://example.org/localOnly',
      }],
      '@graph': [
        { '@id': './', '@type': 'Dataset', title: 'ARP title', author: { '@id': '#author' },
          keyword: [{ '@id': '#one' }, { '@id': '#two' }], localOnly: 'keep me' },
        { '@id': '#author', '@type': 'author', authorName: 'Ada Lovelace' },
        { '@id': '#one', '@type': 'keyword', keywordValue: 'metadata' },
        { '@id': '#two', '@type': 'keyword', keywordValue: 'research object' },
      ],
    }
    const result = buildRohubAnnotation(crate, arpRohubCrosswalk)
    expect(result.annotationBody['@context']).toEqual([
      ...crate['@context'], { schema: 'https://schema.org/' },
    ])
    const root = graph(result.annotationBody)[0]
    const author = graph(result.annotationBody)[1]
    expect(root['https://schema.org/name']).toBe('ARP title')
    expect(root['https://schema.org/keywords']).toEqual(['metadata', 'research object'])
    expect(root['https://example.org/localOnly'] ?? root.localOnly).toBe('keep me')
    expect(root['https://schema.org/author']).toEqual({ '@id': '#author' })
    expect(author['https://schema.org/name']).toBe('Ada Lovelace')
    expect(author['@type']).toEqual(['author', 'https://schema.org/Person'])
    expect(result.mappedRuleIds).toEqual(expect.arrayContaining([
      'rohub.title', 'rohub.author', 'rohub.keywords',
    ]))
  })
})

