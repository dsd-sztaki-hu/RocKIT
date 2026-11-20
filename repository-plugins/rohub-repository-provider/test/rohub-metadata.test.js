const { readCrateMetadata, personMatches } = require('../src/rohub-metadata')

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
    authors: [{ name: 'Zoltán', orcid: 'https://orcid.org/0000-0001-2345-678X' }], keywords: ['Science'] })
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
