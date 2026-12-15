import { invenioExportFormDefaults } from './invenio-export-form-defaults'

const crate = {
  '@graph': [
    {
      '@id': './', '@type': 'Dataset', name: 'Crate title', datePublished: '2026-03-04',
      description: 'Crate description', creator: [{ '@id': '#ada' }, { '@id': '#org' }],
      license: { '@id': 'https://creativecommons.org/licenses/by/4.0/' },
    },
    { '@id': '#ada', '@type': 'Person', givenName: 'Ada', familyName: 'Lovelace' },
    { '@id': '#org', '@type': 'Organization', name: 'Research Institute' },
  ],
}

it('prefills editable Invenio fields from RO-Crate metadata', () => {
  expect(invenioExportFormDefaults(crate)).toMatchObject({
    title: 'Crate title', publicationDate: '2026-03-04', resourceTypeId: 'dataset',
    creatorsText: 'Lovelace, Ada\nOrganization: Research Institute',
    description: 'Crate description', licenseId: 'cc-by-4.0',
  })
})

it('shows selected crosswalk values and uses RO-Crate values for unmapped fields', () => {
  expect(invenioExportFormDefaults(crate, {
    title: 'Mapped title', publication_date: '2026-05-06',
    creators: [{ name: 'Grace Hopper' }], upload_type: 'publication', publication_type: 'article',
  })).toMatchObject({
    title: 'Mapped title', publicationDate: '2026-05-06', resourceTypeId: 'publication-article',
    creatorsText: 'Grace Hopper', description: 'Crate description', licenseId: 'cc-by-4.0',
  })
})
