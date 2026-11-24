import { applyRohubSyncMetadata, localizeRohubCrate } from './rohub-sync-crosswalk'
import { mergeRoCratesForSync } from './ro-crate-sync-merge'
import arpRohubCrosswalk = require('../crosswalks/arp-rohub-crosswalk.json')

const crate = () => ({
  '@context': ['https://w3id.org/ro/crate/1.1/context', {
    title: 'http://purl.org/dc/terms/title',
    keyword: 'https://dataverse.org/schema/citation/keyword',
    keywordValue: 'https://dataverse.org/schema/citation/keywordValue',
    author: 'http://purl.org/dc/terms/creator',
    authorName: 'https://dataverse.org/schema/citation/authorName',
    dsDescription: 'https://dataverse.org/schema/citation/dsDescription',
    dsDescriptionValue: 'https://dataverse.org/schema/citation/dsDescriptionValue',
  }],
  '@graph': [
    { '@id': './', '@type': 'Dataset', title: 'Local title', keyword: { '@id': '#keyword-1' },
      author: { '@id': '#author-1' }, dsDescription: { '@id': '#description-1' },
      'https://dataverse.org/schema/citation/unmapped': 'keep me' },
    { '@id': '#keyword-1', '@type': 'keyword', name: 'old keyword', keywordValue: 'old keyword',
      '@reverse': { keyword: { '@id': './' } } },
    { '@id': '#author-1', '@type': 'Person', authorName: 'Ada' },
    { '@id': '#description-1', '@type': 'CreativeWork', dsDescriptionValue: 'Old description' },
    { '@id': 'data/result.txt', '@type': 'File', name: 'Local file' },
  ],
})

const native = { title: 'Remote title', description: 'Remote description', keywords: ['new keyword'],
  authors: [{ name: 'Ada', email: 'ada@example.org' }], researchAreas: ['Physics'] }
const resources = [{ path: 'data/result.txt', title: 'Remote file', description: 'Remote file description' }]

it('maps supported ROHub fields into existing ARP entities and preserves unrelated profile metadata', () => {
  const original = crate()
  const result = applyRohubSyncMetadata(original, native, resources, 'complete', arpRohubCrosswalk)
  const graph = result['@graph'] as Array<Record<string, unknown>>
  expect(graph[0]).toMatchObject({ title: 'Remote title', keyword: { '@id': '#keyword-1' },
    author: { '@id': '#author-1' }, 'https://dataverse.org/schema/citation/unmapped': 'keep me' })
  expect(graph[1]).toMatchObject({ name: 'new keyword', keywordValue: 'new keyword',
    '@reverse': { keyword: { '@id': './' } } })
  expect(graph[2]).toMatchObject({ authorName: 'Ada', 'https://schema.org/email': 'ada@example.org' })
  expect(graph[3].dsDescriptionValue).toBe('Remote description')
  expect(graph[4]).toMatchObject({ name: 'Remote file', description: 'Remote file description' })
  expect(original['@graph'][0].title).toBe('Local title')
})

it('retains local scalar values in remote-additions mode', () => {
  const result = applyRohubSyncMetadata(crate(), native, [], 'remote-additions', arpRohubCrosswalk)
  const graph = result['@graph'] as Array<Record<string, unknown>>
  expect(graph[0].title).toBe('Local title')
  expect(graph[0].keyword).toEqual(expect.arrayContaining([{ '@id': '#keyword-1' }]))
})

it('adds remote files and drops removed file entities in complete mode', () => {
  const result = applyRohubSyncMetadata(crate(), native,
    [{ path: 'new/fresh.txt', title: 'Fresh file' }], 'complete', arpRohubCrosswalk)
  const graph = result['@graph'] as Array<Record<string, unknown>>
  expect(graph.some(entity => entity['@id'] === 'data/result.txt')).toBe(false)
  expect(graph).toEqual(expect.arrayContaining([
    expect.objectContaining({ '@id': 'new/', '@type': 'Dataset' }),
    expect.objectContaining({ '@id': 'new/fresh.txt', '@type': 'File', name: 'Fresh file' }),
  ]))
  expect(graph[0].hasPart).toEqual({ '@id': 'new/' })
})

it('removes keyword links in complete mode when ROHub has no keywords', () => {
  const result = applyRohubSyncMetadata(crate(), { ...native, keywords: [] }, [], 'complete', arpRohubCrosswalk)
  const graph = result['@graph'] as Array<Record<string, unknown>>
  expect(graph[0].keyword).toBeUndefined()
  expect(graph[1]['@reverse']).toBeUndefined()
})

it('localizes generated ROHub root and resource IDs before merging crates', () => {
  const rootId = 'https://w3id.org/ro-id/11111111-1111-4111-8111-111111111111'
  const fileId = `${rootId}/resources/resource-a`
  const remote = { '@context': 'https://w3id.org/ro/crate/1.1/context', '@graph': [
    { '@id': `${rootId}/ro-crate-metadata.json`, '@type': 'CreativeWork', about: { '@id': rootId } },
    { '@id': rootId, '@type': 'Dataset', hasPart: { '@id': fileId } },
    { '@id': fileId, '@type': 'File', name: 'Result' },
  ] }
  const result = localizeRohubCrate(remote, [{ path: 'data/result.txt', identifier: 'resource-a' }],
    '11111111-1111-4111-8111-111111111111')
  expect(result['@graph']).toEqual([
    expect.objectContaining({ '@id': 'ro-crate-metadata.json', about: { '@id': './' } }),
    expect.objectContaining({ '@id': './', hasPart: { '@id': 'data/result.txt' } }),
    expect.objectContaining({ '@id': 'data/result.txt' }),
  ])
  expect(remote['@graph'][1]['@id']).toBe(rootId)
})

it('uses the shared sync modes after projecting native metadata onto the remote crate', () => {
  const local = { '@context': { '@vocab': 'https://schema.org/' }, '@graph': [
    { '@id': './', '@type': 'Dataset', name: 'Local title', description: 'Local description' },
    { '@id': '#local-only', '@type': 'CreativeWork', name: 'Local only' },
  ] }
  const remote = localizeRohubCrate({ '@context': local['@context'], '@graph': [
    { '@id': './', '@type': 'Dataset', name: 'Uploaded remote title', description: 'Remote annotation' },
    { '@id': '#remote-only', '@type': 'CreativeWork', name: 'Remote only' },
  ] }, [], '11111111-1111-4111-8111-111111111111')
  const projected = applyRohubSyncMetadata(remote, { title: 'Native title' }, [], 'complete')
  const graph = (mode: 'complete' | 'remote-additions' | 'local-additions') =>
    mergeRoCratesForSync(local, projected, mode)['@graph'] as Array<Record<string, unknown>>
  expect(graph('complete')[0]).toMatchObject({ name: 'Native title', description: 'Remote annotation' })
  expect(graph('complete').some(entity => entity['@id'] === '#local-only')).toBe(false)
  expect(graph('remote-additions')[0]).toMatchObject({ name: 'Local title', description: 'Local description' })
  expect(graph('remote-additions').some(entity => entity['@id'] === '#remote-only')).toBe(true)
  expect(graph('local-additions')[0]).toMatchObject({ name: 'Native title', description: 'Remote annotation' })
  expect(graph('local-additions').some(entity => entity['@id'] === '#local-only')).toBe(true)
})
