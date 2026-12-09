// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
const text = value => typeof value === 'string' && value.trim() ? value.trim() : undefined
const values = value => value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]

function prepareInvenioMetadata(crate) {
  const graph = crate?.['@graph']
  if (!Array.isArray(graph)) throw new Error('The RO-Crate does not contain an @graph array.')
  const root = graph.find(entity => object(entity)?.['@id'] === './')
  if (!root) throw new Error('The RO-Crate does not contain a root Dataset entity.')
  const byId = new Map(graph.filter(object).map(entity => [entity['@id'], entity]))
  const title = text(root.title) || text(root.name)
  const publicationDate = text(root.publication_date) || text(root.datePublished)
  const explicitType = object(root.resource_type)?.id || root.resource_type || root.resourceType
  const resourceType = text(explicitType) || (values(root['@type']).some(type => type === 'Dataset' || type === 'https://schema.org/Dataset') ? 'dataset' : undefined)
  const creators = values(root.creators ?? root.creator ?? root.author)
    .map(candidate => creator(candidate, byId))
    .filter(Boolean)

  const missing = []
  if (!title) missing.push('title or name')
  if (!publicationDate) missing.push('publication_date or datePublished')
  if (!resourceType) missing.push('resource_type or Dataset @type')
  if (!creators.length) missing.push('creator with a personal or organization name')
  if (missing.length) {
    throw new Error(`The RO-Crate is missing InvenioRDM metadata: ${missing.join(', ')}.`)
  }

  const metadata = {
    title,
    publication_date: publicationDate,
    resource_type: { id: resourceType },
    creators,
  }
  const description = text(root.description)
  if (description) metadata.description = description
  return metadata
}

function creator(candidate, byId) {
  const initial = object(candidate)
  const entity = initial?.['@id'] ? byId.get(initial['@id']) || initial : initial
  if (typeof candidate === 'string') {
    return personFromName(candidate)
  }
  if (!entity) return undefined
  if (entity.person_or_org) {
    const person = object(entity.person_or_org)
    if (person?.type === 'organizational' && text(person.name)) {
      return { person_or_org: { type: 'organizational', name: person.name.trim() } }
    }
    if (person?.type === 'personal' && text(person.given_name) && text(person.family_name)) {
      return { person_or_org: { type: 'personal', given_name: person.given_name.trim(), family_name: person.family_name.trim() } }
    }
  }
  const types = values(entity['@type'])
  const name = text(entity.name) || text(entity.authorName)
  if (types.includes('Organization') || entity.type === 'organizational') {
    return name ? { person_or_org: { type: 'organizational', name } } : undefined
  }
  const givenName = text(entity.given_name) || text(entity.givenName)
  const familyName = text(entity.family_name) || text(entity.familyName)
  if (givenName && familyName) {
    return { person_or_org: { type: 'personal', given_name: givenName, family_name: familyName } }
  }
  return name ? personFromName(name) : undefined
}

function personFromName(value) {
  const name = text(value)
  if (!name) return undefined
  const comma = name.indexOf(',')
  const familyName = comma > 0 ? name.slice(0, comma).trim() : name.split(/\s+/).at(-1)
  const givenName = comma > 0 ? name.slice(comma + 1).trim() : name.slice(0, name.length - familyName.length).trim()
  return givenName && familyName
    ? { person_or_org: { type: 'personal', given_name: givenName, family_name: familyName } }
    : undefined
}

module.exports = { prepareInvenioMetadata }
