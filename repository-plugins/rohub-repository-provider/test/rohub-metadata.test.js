const { readCrateMetadata, personMatches, keywordsFromApi } = require('../src/rohub-metadata')

it('reads the ROHub keyword record format and rejects malformed nested values', () => {
  const record = { identifier: 'keyword-record', ro: 'research-object', keywords: ['cica', 'data'] }
  expect(keywordsFromApi([record])).toEqual(['cica', 'data'])
  expect(keywordsFromApi({ results: [record] })).toEqual(['cica', 'data'])
  expect(keywordsFromApi([{ ...record, keywords: [] }])).toEqual([])
  expect(() => keywordsFromApi([{ ...record, keywords: ['cica', {}] }])).toThrow('invalid keyword value')
})

it('uses keyword terms without concatenating display names and retains literal/name-only keywords', async () => {
  const result = await readCrateMetadata({ '@context': {
    '@vocab': 'https://schema.org/', keywordValue: 'https://dataverse.org/schema/citation/keywordValue',
  }, '@graph': [
    { '@id': './', name: 'Crate', keywords: [
      { '@id': '#cica' }, { '@id': '#sziami' }, { '@id': '#different-label' }, { '@id': '#fallback' }, 'Literal keyword',
    ] },
    { '@id': '#cica', name: 'Cica', keywordValue: 'Cica' },
    { '@id': '#sziami', name: 'Sziámi', keywordValue: 'Sziámi' },
    { '@id': '#different-label', name: 'Entity display label', keywordValue: 'Actual term' },
    { '@id': '#fallback', name: 'Name-only keyword', keywordValue: '' },
  ] })
  expect(result.keywords).toEqual(['Cica', 'Sziámi', 'Actual term', 'Name-only keyword', 'Literal keyword'])
})

it('deduplicates mapped Schema.org keyword values against ARP keyword terms', async () => {
  const result = await readCrateMetadata({ '@context': {
    '@vocab': 'https://schema.org/', arpKeyword: 'https://dataverse.org/schema/citation/keyword',
    keywordValue: 'https://dataverse.org/schema/citation/keywordValue',
  }, '@graph': [
    { '@id': './', keywords: ['cica', 'kacsa'], arpKeyword: { '@id': '#kacsa' } },
    { '@id': '#kacsa', keywordValue: 'kacsa' },
  ] })
  expect(result.keywords).toEqual(['cica', 'kacsa'])
})

it('prefers the Citation title over the root entity label without changing person/file names', async () => {
  const result = await readCrateMetadata({ '@context': {
    '@vocab': 'https://schema.org/', title: 'http://purl.org/dc/terms/title',
  }, '@graph': [
    { '@id': './', name: './', title: 'The Citation title', author: { '@id': '#person' } },
    { '@id': '#person', name: 'Person name', title: 'Dr' },
    { '@id': 'file.txt', name: 'File name', title: 'Other title' },
  ] })
  expect(result.title).toBe('The Citation title')
  expect(result.titles).toEqual(['The Citation title', './'])
  expect(result.authors[0].name).toBe('Person name')
  expect(result.files.get('file.txt').title).toBe('File name')
})

it('does not prefill the dataset path as its title when no meaningful title is available', async () => {
  const result = await readCrateMetadata({ '@context': { '@vocab': 'https://schema.org/' }, '@graph': [{ '@id': './', name: './' }] })
  expect(result.title).toBe('')
})

it('projects known properties when a profile contains unmapped terms that trigger JSON-LD safe mode', async () => {
  const result = await readCrateMetadata({ '@context': {
    name: 'https://schema.org/name', description: 'https://schema.org/description',
  }, '@graph': [{ '@id': './', '@type': 'Dataset', name: 'Title', description: 'Description',
    customUnmappedProperty: 'Keep this in the source crate' }] })
  expect(result).toMatchObject({ title: 'Title', description: 'Description' })
})

it('resolves profile aliases and linked author/description/keyword entities using the actual context', async () => {
  const result = await readCrateMetadata({ '@context': {
    title: 'http://purl.org/dc/terms/title', creators: { '@id': 'http://purl.org/dc/terms/creator', '@type': '@id' },
    personName: 'http://xmlns.com/foaf/0.1/name', descriptions: { '@id': 'http://purl.org/dc/terms/description', '@type': '@id' },
    body: 'https://dataverse.org/schema/citation/dsDescriptionValue',
    keywords: { '@id': 'https://dataverse.org/schema/citation/keyword', '@type': '@id' },
    keywordValue: 'https://dataverse.org/schema/citation/keywordValue',
    authorIdentifier: 'https://dataverse.org/schema/citation/authorIdentifier',
  }, '@graph': [
    { '@id': './', title: 'Profile title', creators: { '@id': '#person' }, descriptions: [{ '@id': '#description' }], keywords: [{ '@id': '#word' }] },
    { '@id': '#person', personName: 'Zoltán', authorIdentifier: '0000-0001-2345-678X' },
    { '@id': '#description', body: 'Useful description from the profile' },
    { '@id': '#word', keywordValue: 'Science' },
  ] })
  expect(result).toMatchObject({ title: 'Profile title', description: 'Useful description from the profile',
    authors: [{ name: 'Zoltán', type: 'Person', orcid: 'https://orcid.org/0000-0001-2345-678X' }], keywords: ['Science'] })
})
it('projects Schema.org organisation authors for application-side reverse mapping', async () => {
  const result = await readCrateMetadata({ '@context': { '@vocab': 'https://schema.org/' }, '@graph': [
    { '@id': './', name: 'Title', author: { '@id': '#lab' } },
    { '@id': '#lab', '@type': 'Organization', name: 'Research Lab' },
  ] })
  expect(result.authors).toEqual([{ name: 'Research Lab', type: 'Organization' }])
})
it('distinguishes explicit empty fields from absent fields without interpreting system creator as an author', async () => {
  const result = await readCrateMetadata({ '@context': { '@vocab': 'https://schema.org/' }, '@graph': [
    { '@id': './', name: 'Title', author: [], keywords: [], license: [], creator: { '@id': '#uploader' } },
    { '@id': '#uploader', name: 'Account owner' },
  ] })
  expect(result).toMatchObject({ authors: [], keywords: [], license: null })
  expect(result.description).toBeUndefined()
})
it('does not match conflicting ORCIDs by email but allows email lookup when the server has no ORCID', () => {
  const local = { email: 'me@example.org', orcid: 'https://orcid.org/0000-0001-2345-678X' }
  expect(personMatches(local, { email: 'me@example.org' })).toBe(true)
  expect(personMatches(local, { email: 'me@example.org', orcid: 'https://orcid.org/0000-0002-2345-678X' })).toBe(false)
})
it('rejects missing contexts and unnamed author references before publishing anything', async () => {
  await expect(readCrateMetadata({ '@graph': [] })).rejects.toThrow('@context')
  await expect(readCrateMetadata({ '@context': { '@vocab': 'https://schema.org/' }, '@graph': [
    { '@id': './', author: { '@id': '#unknown' } },
  ] })).rejects.toThrow('author has no mapped name')
})
