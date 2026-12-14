// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { InvenioClient } = require('../src/invenio-client')
const { invenioCreateOptions } = require('../src/invenio-create-options')

it('lists every page of the connected repository resource types for the selector', async () => {
  const fetchImpl = jest.fn(async url => ({
    ok: true,
    text: async () => JSON.stringify(url.includes('page=1')
      ? { hits: { hits: [{ id: 'dataset', title: { en: 'Dataset' } }], total: 2 }, links: { next: 'page 2' } }
      : { hits: { hits: [{ id: 'software', title: { en: 'Software' } }], total: 2 }, links: {} }),
  }))
  const repository = { baseUrl: 'https://repo.example.org', apiKey: 'secret' }
  const result = await invenioCreateOptions({
    repository,
    clientFactory: config => new InvenioClient({
      baseUrl: config.baseUrl, token: config.apiKey, fetchImpl,
    }),
  })
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
    'https://repo.example.org/api/vocabularies/resourcetypes?size=100&page=1',
    'https://repo.example.org/api/vocabularies/resourcetypes?size=100&page=2',
  ])
  expect(result.fields.find(field => field.id === 'resourceTypeId').options).toEqual([
    { value: 'dataset', label: 'Dataset (dataset)' },
    { value: 'software', label: 'Software (software)' },
  ])
})

it('rejects invalid vocabulary responses instead of offering arbitrary IDs', async () => {
  const repository = { baseUrl: 'https://repo.example.org', apiKey: 'secret' }
  await expect(invenioCreateOptions({
    repository,
    clientFactory: () => ({ listResourceTypes: async () => [] }),
  })).rejects.toThrow(/no available resource types/)
  const client = new InvenioClient({
    ...repository, token: repository.apiKey,
    fetchImpl: async () => ({ ok: true, text: async () => JSON.stringify({ message: 'not a vocabulary' }) }),
  })
  await expect(client.listResourceTypes()).rejects.toThrow(/did not return a resource type vocabulary/)
})
