// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

type JsonObject = Record<string, unknown>

const object = (value: unknown): JsonObject | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined
const text = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
const list = (value: unknown): unknown[] => value == null ? [] : Array.isArray(value) ? value : [value]

/** Values shown in the InvenioRDM export dialog before the user edits them. */
export function invenioExportFormDefaults(crate: JsonObject, mapped: JsonObject = {}): Record<string, string> {
  const graph = Array.isArray(crate['@graph']) ? crate['@graph'].map(object).filter(Boolean) as JsonObject[] : []
  const root = graph.find(entity => entity['@id'] === './') ?? {}
  const byId = new Map(graph.map(entity => [text(entity['@id']), entity]))
  const resourceType = object(mapped.resource_type)?.id ?? mapped.resource_type ??
    (mapped.upload_type === 'publication' && text(mapped.publication_type)
      ? `publication-${mapped.publication_type}`
      : mapped.upload_type === 'image' && text(mapped.image_type)
        ? `image-${mapped.image_type}` : mapped.upload_type)
  const rootType = object(root.resource_type)?.id ?? root.resource_type ?? root.resourceType
  const mappedCreators = list(mapped.creators).map(creatorName).filter(Boolean)
  const rootCreators = list(root.creators ?? root.creator ?? root.author)
    .map(candidate => {
      const entity = object(candidate)
      return creatorName(entity?.['@id'] ? byId.get(text(entity['@id'])) ?? entity : candidate)
    }).filter(Boolean)
  const publicationDate = text(mapped.publication_date) || text(root.publication_date) || text(root.datePublished)
  const rootIsDataset = list(root['@type']).some(type => type === 'Dataset' || type === 'https://schema.org/Dataset')

  return {
    title: text(mapped.title) || text(root.title) || text(root.name),
    publicationDate: /^\d{4}-\d{2}-\d{2}T/.test(publicationDate)
      ? publicationDate.slice(0, 10) : publicationDate,
    resourceTypeId: text(resourceType) || text(rootType) || (rootIsDataset ? 'dataset' : ''),
    creatorsText: (mappedCreators.length ? mappedCreators : rootCreators).join('\n'),
    description: text(mapped.description) || text(root.description),
    licenseId: licenseId(mapped.license) || licenseId(root.license),
    accessRight: text(mapped.access_right) || text(root.access_right),
    embargoUntil: text(mapped.embargo_date) || text(root.embargo_date),
  }
}

function creatorName(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  const entity = object(value)
  if (!entity) return ''
  const person = object(entity.person_or_org) ?? entity
  const types = list(entity['@type'])
  const name = text(person.name) || text(entity.authorName)
  if (person.type === 'organizational' || person.type === 'organization' || types.includes('Organization')) {
    return name ? `Organization: ${name}` : ''
  }
  const given = text(person.given_name) || text(person.givenName)
  const family = text(person.family_name) || text(person.familyName)
  return given && family ? `${family}, ${given}` : name
}

function licenseId(value: unknown): string {
  const raw = text(value) || text(object(value)?.['@id']) || text(object(value)?.id)
  if (!raw) return ''
  if (raw === 'cc-by') return 'cc-by-4.0'
  if (raw === 'cc-zero') return 'cc0-1.0'
  const license = raw.match(/creativecommons\.org\/licenses\/([^/]+)\/([\d.]+)/i)
  if (license) return `cc-${license[1].toLowerCase()}-${license[2]}`
  const publicDomain = raw.match(/creativecommons\.org\/publicdomain\/zero\/([\d.]+)/i)
  if (publicDomain) return `cc0-${publicDomain[1]}`
  return raw
}
