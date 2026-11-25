import { applyRohubSyncMetadata } from './rohub-sync-crosswalk'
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
  expect(graph[0]).toMatchObject({ title: 'Remote title', keyword: { '@id': '#rohub-sync-keyword-1' },
    author: { '@id': '#author-1' }, 'https://dataverse.org/schema/citation/unmapped': 'keep me' })
  expect(graph[1]['@reverse']).toBeUndefined()
  expect(graph.find(entity => entity['@id'] === '#rohub-sync-keyword-1')).toMatchObject({
    name: 'new keyword', keywordValue: 'new keyword',
    '@reverse': { keyword: { '@id': './' } } })
  expect(graph[2]).toMatchObject({ authorName: 'Ada' })
  expect(graph[2]['https://schema.org/email']).toBeUndefined()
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

it('matches Schema.org keyword values to ARP terms without duplicating entities', () => {
  const local = crate()
  const keyword = local['@graph'][1] as Record<string, unknown>
  keyword.name = 'kacsa'
  keyword.keywordValue = 'kacsa'

  const result = applyRohubSyncMetadata(local, {
    ...native, keywords: ['cica', 'kacsa', 'kacsa'],
  }, [], 'complete', arpRohubCrosswalk)
  const graph = result['@graph'] as Array<Record<string, unknown>>
  const references = graph[0].keyword as Array<Record<string, unknown>>
  const linked = references.map(reference => graph.find(entity => entity['@id'] === reference['@id'])!)

  expect(references).toHaveLength(2)
  expect(linked.map(entity => entity.keywordValue)).toEqual(['cica', 'kacsa'])
  expect(linked.find(entity => entity.keywordValue === 'kacsa')?.['@id']).toBe('#keyword-1')
})

it('does not reverse-sync ROHub authors or introduce unmapped ARP properties', () => {
  const local = crate()
  const author = local['@graph'][2] as Record<string, unknown>
  author['@id'] = '#stable-author'
  author.authorName = 'Old display name'
  author['http://purl.org/spar/datacite/AgentIdentifier'] = 'https://orcid.org/0000-0001-2345-6789'
  ;(local['@graph'][0] as Record<string, unknown>).author = { '@id': '#stable-author' }

  const result = applyRohubSyncMetadata(local, {
    ...native,
    researchAreas: ['Physics'],
    license: 'https://example.org/license',
    authors: [{
      name: 'New display name',
      orcid: '0000-0001-2345-6789',
      email: 'remote@example.org',
      affiliation: 'SZTAKI',
    }],
  }, [], 'complete', arpRohubCrosswalk)
  const graph = result['@graph'] as Array<Record<string, unknown>>
  const root = graph[0]
  const syncedAuthor = graph.find(entity => entity['@id'] === '#stable-author')

  expect(root.author).toEqual({ '@id': '#stable-author' })
  expect(root['http://purl.org/dc/terms/subject']).toBeUndefined()
  expect(root['https://schema.org/license']).toBeUndefined()
  expect(syncedAuthor).toMatchObject({
    '@id': '#stable-author',
    '@type': 'Person',
    authorName: 'Old display name',
  })
  expect(syncedAuthor?.['https://dataverse.org/schema/citation/authorAffiliation']).toBeUndefined()
  expect(syncedAuthor?.['https://schema.org/email']).toBeUndefined()
})

it('creates keyword entities without creating reverse-mapped authors', () => {
  const local = crate()
  const root = local['@graph'][0] as Record<string, unknown>
  delete root.author
  delete root.keyword
  local['@graph'] = local['@graph'].filter(entity =>
    entity['@id'] !== '#author-1' && entity['@id'] !== '#keyword-1')

  const result = applyRohubSyncMetadata(local, native, resources, 'complete', arpRohubCrosswalk)
  const graph = result['@graph'] as Array<Record<string, unknown>>
  const syncedRoot = graph.find(entity => entity['@id'] === './')!
  const keywordRef = syncedRoot.keyword as Record<string, unknown>

  expect(syncedRoot.author).toBeUndefined()
  expect(graph.some(entity => entity['@type'] === 'author')).toBe(false)
  expect(graph.find(entity => entity['@id'] === keywordRef['@id'])).toMatchObject({
    '@type': 'keyword', keywordValue: 'new keyword',
  })
})
