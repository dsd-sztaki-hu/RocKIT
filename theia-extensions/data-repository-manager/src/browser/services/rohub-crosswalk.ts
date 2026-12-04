// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems.
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import type { CrosswalkDocument } from 'crosswalk-manager/lib/browser/crosswalk-manager-types'

type JsonObject = Record<string, unknown>

interface EntityMapping {
  sourceProperty: string
  targetProperty: string
  operation: 'copy' | 'organization' | 'propertyValue'
  schemeProperty?: string
}

interface RohubRule {
  id: string
  scope: 'root'
  sourceProperty: string
  targetProperty: string
  operation: 'copy' | 'linkedText' | 'linkedEntities'
  valueProperty?: string
  entityType?: string
  entityMappings?: EntityMapping[]
}

interface RohubCrosswalk extends CrosswalkDocument {
  crosswalks?: {
    arpRoCrateToSchemaOrg?: {
      unmappedPolicy?: string
      mappings?: RohubRule[]
    }
  }
}

export interface RohubAnnotationResult {
  annotationBody: JsonObject
  mappedRuleIds: string[]
}

const SCHEMA_CONTEXT = 'https://schema.org/'
const RO_CRATE_CONTEXT = /^https?:\/\/w3id\.org\/ro\/crate\/1\.[12]\/context$/
const RO_CRATE_SCHEMA_TERMS = new Set([
  'Dataset', 'File', 'CreativeWork', 'Person', 'Organization', 'ContactPoint', 'PropertyValue',
  'name', 'description', 'author', 'creator', 'affiliation', 'contactPoint', 'email', 'identifier',
  'propertyID', 'value', 'keywords', 'citation', 'language', 'spatialCoverage', 'Place', 'instrument',
  'location', 'distribution', 'contentUrl', 'hasPart', 'isPartOf', 'license', 'datePublished',
])

const isObject = (value: unknown): value is JsonObject =>
  !!value && typeof value === 'object' && !Array.isArray(value)

const values = (value: unknown): unknown[] =>
  value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]

const meaningful = (value: unknown): boolean =>
  typeof value !== 'string' || (value.trim().length > 0 && value !== './' && value !== '.')

function contextEntries(context: unknown): unknown[] {
  return values(context).flatMap(entry => Array.isArray(entry) ? entry : [entry])
}

function definitions(context: unknown): JsonObject {
  const result: JsonObject = Object.create(null) as JsonObject
  for (const entry of contextEntries(context)) {
    if (typeof entry === 'string' && /^https?:\/\/schema\.org\/?$/.test(entry)) {
      result['@vocab'] = SCHEMA_CONTEXT
    } else if (typeof entry === 'string' && RO_CRATE_CONTEXT.test(entry)) {
      for (const term of RO_CRATE_SCHEMA_TERMS) result[term] = `${SCHEMA_CONTEXT}${term}`
    } else if (isObject(entry)) {
      Object.assign(result, entry)
    }
  }
  return result
}

function expandTerm(term: string, context: unknown): string {
  if (term.startsWith('@') || /^[a-z][a-z\d+.-]*:\/\//i.test(term)) return term
  const defs = definitions(context)
  const definition = defs[term]
  const id = isObject(definition) ? definition['@id'] : definition
  if (typeof id === 'string') return expandCompactIri(id, defs)
  return expandCompactIri(term, defs)
}

function expandCompactIri(term: string, defs: JsonObject): string {
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(term)) return term
  const separator = term.indexOf(':')
  if (separator > 0) {
    const prefix = defs[term.slice(0, separator)]
    const namespace = isObject(prefix) ? prefix['@id'] : prefix
    if (typeof namespace === 'string') return namespace + term.slice(separator + 1)
  }
  const vocab = defs['@vocab']
  return separator < 0 && typeof vocab === 'string' ? vocab + term : term
}

function propertyKeys(entity: JsonObject, iri: string, inheritedContext: unknown): string[] {
  const context = [...contextEntries(inheritedContext), ...contextEntries(entity['@context'])]
  return Object.keys(entity).filter(key => expandTerm(key, context) === iri)
}

function propertyValues(entity: JsonObject, iri: string, context: unknown): unknown[] {
  return propertyKeys(entity, iri, context).flatMap(key => values(entity[key])).filter(meaningful)
}

function setProperty(entity: JsonObject, iri: string, value: unknown): void {
  const incoming = values(value).filter(meaningful)
  if (!incoming.length) return
  const existing = values(entity[iri]).filter(meaningful)
  const unique = new Map<string, unknown>()
  for (const item of [...existing, ...incoming]) {
    const key = isObject(item) ? `object:${String(item['@id'] ?? JSON.stringify(item))}` : `${typeof item}:${String(item)}`
    if (!unique.has(key)) unique.set(key, item)
  }
  const combined = [...unique.values()]
  entity[iri] = combined.length === 1 ? combined[0] : combined
}

function rootEntity(crate: JsonObject, graph: JsonObject[]): JsonObject | undefined {
  const descriptor = graph.find(entity => String(entity['@id'] ?? '').replace(/^\.\//, '') === 'ro-crate-metadata.json')
  const about = isObject(descriptor?.about) ? descriptor?.about['@id'] : undefined
  return graph.find(entity => entity['@id'] === about) ?? graph.find(entity => entity['@id'] === './')
}

function referenceEntity(value: unknown, byId: Map<string, JsonObject>): JsonObject | undefined {
  if (!isObject(value)) return undefined
  const id = value['@id']
  return typeof id === 'string' ? byId.get(id) ?? value : value
}

function compactAnnotation(crate: JsonObject): JsonObject {
  const cloned = JSON.parse(JSON.stringify(crate)) as JsonObject
  const sourceContext = cloned['@context']
  cloned['@context'] = [
    ...(Array.isArray(sourceContext) ? sourceContext : [sourceContext]),
    { schema: SCHEMA_CONTEXT },
  ]
  return cloned
}

function addEntityType(entity: JsonObject, typeIri: string): void {
  const types = values(entity['@type'])
  if (!types.includes(typeIri)) entity['@type'] = types.length ? [...types, typeIri] : typeIri
}

function applyEntityMapping(
  entity: JsonObject,
  mapping: EntityMapping,
  context: unknown,
  graph: JsonObject[],
): void {
  const source = propertyValues(entity, mapping.sourceProperty, context)
  if (!source.length) return
  if (mapping.operation === 'copy') {
    setProperty(entity, mapping.targetProperty, source)
    return
  }
  if (mapping.operation === 'organization') {
    const organizations = source.map((name, index) => {
      if (isObject(name)) return name
      const ownerId = typeof entity['@id'] === 'string' ? entity['@id'] : '#entity'
      const organization: JsonObject = {
        '@id': `${ownerId}-affiliation-${index + 1}`,
        '@type': 'https://schema.org/Organization',
        'https://schema.org/name': name,
      }
      graph.push(organization)
      return { '@id': organization['@id'] }
    })
    setProperty(entity, mapping.targetProperty, organizations)
    return
  }
  const schemes = mapping.schemeProperty
    ? propertyValues(entity, mapping.schemeProperty, context) : []
  const identifiers = source.map((identifier, index) => ({
    '@type': 'https://schema.org/PropertyValue',
    ...(schemes[index] ?? schemes[0] ? { 'https://schema.org/propertyID': schemes[index] ?? schemes[0] } : {}),
    'https://schema.org/value': identifier,
  }))
  setProperty(entity, mapping.targetProperty, identifiers)
}

function applyRule(rule: RohubRule, root: JsonObject, graph: JsonObject[], context: unknown): boolean {
  const source = propertyValues(root, rule.sourceProperty, context)
  if (!source.length) return false
  if (rule.operation === 'copy') {
    setProperty(root, rule.targetProperty, source)
    return true
  }
  const byId = new Map(graph.flatMap(entity =>
    typeof entity['@id'] === 'string' ? [[entity['@id'], entity] as [string, JsonObject]] : []))
  if (rule.operation === 'linkedText') {
    const texts = source.flatMap(item => {
      if (typeof item === 'string') return [item]
      const linked = referenceEntity(item, byId)
      return linked && rule.valueProperty ? propertyValues(linked, rule.valueProperty, context) : []
    }).filter(value => ['string', 'number', 'boolean'].includes(typeof value))
    setProperty(root, rule.targetProperty, texts)
    return texts.length > 0
  }
  const links: unknown[] = []
  for (const value of source) {
    const entity = referenceEntity(value, byId)
    if (!entity) continue
    if (rule.entityType) addEntityType(entity, rule.entityType)
    for (const mapping of rule.entityMappings ?? []) {
      applyEntityMapping(entity, mapping, context, graph)
    }
    links.push(typeof entity['@id'] === 'string' ? { '@id': entity['@id'] } : entity)
  }
  setProperty(root, rule.targetProperty, links)
  return links.length > 0
}

/**
 * Builds the JSON-LD annotation in the application process. With no selected
 * crosswalk the crate is already Schema.org metadata and is passed through.
 * With `arp-rohub`, reviewed Schema.org statements are added and every
 * unmatched source statement remains in its original vocabulary.
 */
export function buildRohubAnnotation(
  crate: JsonObject,
  crosswalk?: CrosswalkDocument,
): RohubAnnotationResult {
  const annotationBody = compactAnnotation(crate)
  const graph = Array.isArray(annotationBody['@graph'])
    ? annotationBody['@graph'].filter(isObject) : []
  const root = rootEntity(annotationBody, graph)
  if (!root) throw new Error('The RO-Crate has no root dataset for the ROHub annotation.')
  if (!crosswalk) return { annotationBody, mappedRuleIds: [] }
  const rules = (crosswalk as RohubCrosswalk).crosswalks?.arpRoCrateToSchemaOrg?.mappings
  if (!Array.isArray(rules)) {
    throw new Error(`The selected crosswalk '${crosswalk.id}' has no ARP-to-ROHub mappings.`)
  }
  const context = annotationBody['@context']
  const mappedRuleIds = rules.filter(rule => applyRule(rule, root, graph, context)).map(rule => rule.id)
  return { annotationBody, mappedRuleIds }
}

