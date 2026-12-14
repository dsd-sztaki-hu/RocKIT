// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

async function invenioCreateOptions({ repository, clientFactory }) {
  const resourceTypes = await clientFactory(repository).listResourceTypes()
  const options = resourceTypes.map(resourceType => {
    const id = typeof resourceType?.id === 'string' ? resourceType.id.trim() : ''
    const title = localizedTitle(resourceType?.title)
    return id ? { value: id, label: title && title !== id ? `${title} (${id})` : id } : undefined
  }).filter(Boolean).sort((a, b) => a.label.localeCompare(b.label))
  if (!options.length) throw new Error('This InvenioRDM repository has no available resource types.')
  return { fields: [
    {
      id: 'title', label: 'Title', type: 'text',
      description: 'Review or edit the value from the RO-Crate.',
    },
    {
      id: 'publicationDate', label: 'Publication date', type: 'date',
      description: 'Review or edit the value from the RO-Crate.',
    },
    {
      id: 'resourceTypeId', label: 'Resource type', type: 'select', required: true,
      searchable: true, options,
      description: 'Choose a resource type available in this InvenioRDM repository.',
    },
    {
      id: 'creatorsText', label: 'Creators', type: 'textarea',
      description: 'One per line as Family, Given. Prefix an organization with Organization: .',
    },
    {
      id: 'description', label: 'Description', type: 'textarea',
      description: 'Review or edit the value from the RO-Crate.',
    },
    {
      id: 'licenseId', label: 'License ID', type: 'text',
      description: 'Optional. Enter an ID available in this repository, such as cc-by-4.0.',
    },
    {
      id: 'accessRight', label: 'Access', type: 'select',
      description: 'Review or change the value from the RO-Crate.',
      options: [
        { value: 'open', label: 'Public' },
        { value: 'restricted', label: 'Restricted files' },
        { value: 'private', label: 'Private record and files' },
        { value: 'embargoed', label: 'Embargoed files' },
      ],
    },
    {
      id: 'embargoUntil', label: 'Embargo end date', type: 'date',
      visibleWhen: { field: 'accessRight', values: ['embargoed'] },
    },
  ] }
}

function localizedTitle(value) {
  if (typeof value === 'string') return value.trim()
  if (!value || typeof value !== 'object') return ''
  if (typeof value.en === 'string') return value.en.trim()
  return Object.values(value).find(text => typeof text === 'string' && text.trim())?.trim() || ''
}

module.exports = { invenioCreateOptions }
