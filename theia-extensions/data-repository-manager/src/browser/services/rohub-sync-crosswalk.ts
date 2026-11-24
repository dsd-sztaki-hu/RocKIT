// Copyright (C) 2026 SZTAKI. SPDX-License-Identifier: Apache-2.0
import type { CrosswalkDocument } from 'crosswalk-manager/lib/browser/crosswalk-manager-types'
import type { RepositorySyncMode } from '../types'

type JsonObject = Record<string, unknown>
type Native = {
  title?: string
  description?: string
  researchAreas?: string[]
  keywords?: string[]
  authors?: Array<{ name: string; email?: string; orcid?: string; affiliation?: string }>
  license?: string | null
}
type Resource = { path: string; identifier?: string; sharedLink?: string; title?: string; description?: string }
type ReverseRule = { id: string; sourceProperty: string; valueProperty?: string;
  entityMappings?: Array<{ sourceProperty: string; targetProperty: string; schemeProperty?: string }> }
type CrosswalkWithRules = CrosswalkDocument & { crosswalks?: { arpRoCrateToSchemaOrg?: { mappings?: ReverseRule[] } } }

const isObject = (value: unknown): value is JsonObject => !!value && typeof value === 'object' && !Array.isArray(value)
const values = (value: unknown): unknown[] => value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]
const text = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const schema = (name: string): string => `https://schema.org/${name}`
const dc = (name: string): string => `http://purl.org/dc/terms/${name}`
const hasType = (entity: JsonObject, type: string): boolean =>
  values(entity['@type']).some(value => typeof value === 'string' && value.split(/[/#:]/).pop() === type)

/** Replaces ROHub's root and resource URLs with workspace RO-Crate IDs. */
export function localizeRohubCrate(remoteCrate: JsonObject, resources: Resource[], remoteId: string): JsonObject {
  const crate = clone(remoteCrate)
  const graph = values(crate['@graph']).filter(isObject)
  if (!graph.length) throw new Error('ROHub returned an empty RO-Crate graph.')
  const descriptor = graph.find(entity => text(entity['@id']).split('/').pop() === 'ro-crate-metadata.json')
  const about = isObject(descriptor?.about) ? text(descriptor.about['@id']) : ''
  const remoteRoot = graph.find(entity => entity['@id'] === './') ||
    graph.find(entity => entity['@id'] === about && hasType(entity, 'Dataset')) ||
    graph.find(entity => hasType(entity, 'Dataset') &&
      text(entity['@id']).replace(/\/$/, '').endsWith(`/ro-id/${remoteId}`))
  if (!remoteRoot || typeof remoteRoot['@id'] !== 'string') {
    throw new Error('Could not identify the root dataset in ROHub’s generated RO-Crate.')
  }
  const ids = new Map<string, string>([[remoteRoot['@id'], './']])
  const rootBase = remoteRoot['@id'].replace(/\/$/, '')
  for (const generated of ['ro-crate-metadata.json', 'ro-crate-preview.html']) ids.set(`${rootBase}/${generated}`, generated)
  for (const resource of resources) {
    const localPath = resource.path.replace(/^\.\//, '')
    if (resource.sharedLink) ids.set(resource.sharedLink, localPath)
    if (resource.identifier) ids.set(`${rootBase}/resources/${resource.identifier}`, localPath)
  }
  for (const entity of graph.filter(candidate => hasType(candidate, 'File'))) {
    const id = text(entity['@id'])
    if (!id || ids.has(id)) continue
    const candidates = resources.filter(resource =>
      id === resource.path || id === `./${resource.path}` ||
      Boolean(resource.identifier && id.endsWith(`/resources/${resource.identifier}`)))
    if (candidates.length === 1) ids.set(id, candidates[0].path.replace(/^\.\//, ''))
    if (candidates.length > 1) throw new Error(`ROHub returned an ambiguous file ID: ${id}`)
  }
  const rewrite = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(rewrite)
    else if (isObject(value)) for (const [key, child] of Object.entries(value)) {
      if (key === '@id' && typeof child === 'string' && ids.has(child)) value[key] = ids.get(child)
      else rewrite(child)
    }
  }
  rewrite(crate)
  const seen = new Set<string>()
  for (const entity of graph) {
    const id = text(entity['@id'])
    if (id && seen.has(id)) throw new Error(`ROHub generated duplicate entities for ${id} after path mapping.`)
    if (id) seen.add(id)
  }
  return crate
}

function definitions(context: unknown): JsonObject {
  const result: JsonObject = {}
  for (const item of values(context)) {
    if (isObject(item)) Object.assign(result, item)
    else if (typeof item === 'string' && item.startsWith('https://w3id.org/ro/crate/')) {
      for (const term of ['name', 'description', 'license', 'author', 'keywords', 'hasPart']) result[term] = schema(term)
    } else if (item === 'https://schema.org' || item === 'https://schema.org/') result['@vocab'] = 'https://schema.org/'
  }
  return result
}

function expand(key: string, context: unknown): string {
  if (/^https?:\/\//.test(key)) return key
  const defs = definitions(context)
  const definition = defs[key]
  const id = isObject(definition) ? definition['@id'] : definition
  if (typeof id === 'string') return id
  return typeof defs['@vocab'] === 'string' ? defs['@vocab'] + key : key
}

function read(entity: JsonObject, iri: string, context: unknown): unknown[] {
  return Object.entries(entity).filter(([key]) => expand(key, context) === iri).flatMap(([, value]) => values(value))
}

function preferredKey(iri: string, context: unknown): string {
  const key = Object.keys(definitions(context)).find(candidate => !candidate.startsWith('@') && expand(candidate, context) === iri)
  return key || iri
}

function mergeValues(local: unknown[], remote: unknown[], mode: RepositorySyncMode): unknown[] {
  if (mode === 'complete') return remote
  const ordered = mode === 'remote-additions' ? [...local, ...remote] : [...remote, ...local]
  return [...new Map(ordered.map(value => [JSON.stringify(value), value])).values()]
}

function set(entity: JsonObject, iri: string, remote: unknown[], context: unknown, mode: RepositorySyncMode): void {
  const keys = Object.keys(entity).filter(key => expand(key, context) === iri)
  const local = keys.flatMap(key => values(entity[key]))
  const merged = mergeValues(local, remote, mode)
  for (const key of keys) delete entity[key]
  if (merged.length) entity[keys[0] || preferredKey(iri, context)] = merged.length === 1 ? merged[0] : merged
}

function setScalar(entity: JsonObject, iri: string, remote: unknown, context: unknown, mode: RepositorySyncMode): void {
  const current = read(entity, iri, context)[0]
  const selected = mode === 'remote-additions' && current !== undefined ? current : remote
  set(entity, iri, selected === undefined || selected === null ? [] : [selected], context, 'complete')
}

function nextId(graph: JsonObject[], prefix: string): string {
  const taken = new Set(graph.map(entity => entity['@id']))
  let index = 1
  while (taken.has(`#rohub-sync-${prefix}-${index}`)) index++
  return `#rohub-sync-${prefix}-${index}`
}

function reverseLink(entity: JsonObject, iri: string, context: unknown, linked: boolean): void {
  const reverse = isObject(entity['@reverse']) ? entity['@reverse'] : {}
  for (const key of Object.keys(reverse).filter(key => expand(key, context) === iri)) delete reverse[key]
  if (linked) reverse[preferredKey(iri, context)] = { '@id': './' }
  if (Object.keys(reverse).length) entity['@reverse'] = reverse
  else delete entity['@reverse']
}

function linkedText(root: JsonObject, graph: JsonObject[], context: unknown,
  linkIri: string, valueIri: string, remoteTexts: string[], mode: RepositorySyncMode,
  prefix: string): void {
  const byId = new Map(graph.map(entity => [entity['@id'], entity]))
  const old = read(root, linkIri, context).filter(isObject)
  const oldEntities = old.map(ref => byId.get(ref['@id']) || ref).filter(isObject)
  const localTexts = oldEntities.flatMap(entity => read(entity, valueIri, context)).map(text).filter(Boolean)
  const selected = mergeValues(localTexts, remoteTexts, mode).map(text).filter(Boolean)
  const used = new Set<JsonObject>()
  const references = selected.map(value => {
    let entity = oldEntities.find(candidate => !used.has(candidate) && read(candidate, valueIri, context).some(item => text(item) === value))
    entity ||= oldEntities.find(candidate => !used.has(candidate))
    if (!entity) {
      entity = { '@id': nextId(graph, prefix), '@type': prefix === 'keyword' ? 'keyword' : 'dsDescription' }
      graph.push(entity)
    }
    used.add(entity)
    const previous = text(read(entity, valueIri, context)[0])
    if (!text(read(entity, schema('name'), context)[0]) ||
      text(read(entity, schema('name'), context)[0]) === previous) {
      setScalar(entity, schema('name'), value, context, 'complete')
    }
    set(entity, valueIri, [value], context, 'complete')
    reverseLink(entity, linkIri, context, true)
    return { '@id': entity['@id'] }
  })
  if (mode === 'complete') for (const entity of oldEntities.filter(candidate => !used.has(candidate))) {
    reverseLink(entity, linkIri, context, false)
  }
  set(root, linkIri, references, context, 'complete')
}

/** Maps the native fields supported by ROHub Update back into the local profile. */
export function applyRohubSyncMetadata(
  localCrate: JsonObject, native: Native, resources: Resource[],
  mode: RepositorySyncMode, crosswalk?: CrosswalkDocument,
): JsonObject {
  const crate = clone(localCrate)
  const graph = values(crate['@graph']).filter(isObject)
  const root = graph.find(entity => entity['@id'] === './')
  if (!root) throw new Error('The local RO-Crate has no root dataset.')
  const context = crate['@context']
  const arpProfile = crosswalk?.id === 'arp-rohub'
  if (crosswalk && !arpProfile) throw new Error(`ROHub Sync does not support reverse mapping with '${crosswalk.id}'.`)
  const rules = (crosswalk as CrosswalkWithRules | undefined)?.crosswalks?.arpRoCrateToSchemaOrg?.mappings
  if (arpProfile && !Array.isArray(rules)) throw new Error('The ARP - ROHub crosswalk has no reverse mappings.')
  const rule = (id: string): ReverseRule => {
    const found = rules?.find(candidate => candidate.id === id)
    if (!found) throw new Error(`The ARP - ROHub crosswalk is missing '${id}'.`)
    return found
  }
  const titleIri = arpProfile ? rule('rohub.title').sourceProperty : schema('name')
  const descriptionRule = arpProfile ? rule('rohub.description') : undefined
  const keywordsRule = arpProfile ? rule('rohub.keywords') : undefined
  const authorRule = arpProfile ? rule('rohub.author') : undefined
  const authorNameIri = authorRule?.entityMappings?.find(mapping => mapping.targetProperty === schema('name'))?.sourceProperty
  const authorAffiliationIri = authorRule?.entityMappings?.find(mapping => mapping.targetProperty === schema('affiliation'))?.sourceProperty
  const authorIdentifier = authorRule?.entityMappings?.find(mapping => mapping.targetProperty === schema('identifier'))

  if (typeof native.title === 'string') setScalar(root, titleIri, native.title, context, mode)
  if (typeof native.description === 'string') {
    if (descriptionRule?.valueProperty) linkedText(root, graph, context, descriptionRule.sourceProperty, descriptionRule.valueProperty,
      [native.description], mode, 'description')
    else setScalar(root, schema('description'), native.description, context, mode)
  }
  if (Array.isArray(native.keywords)) {
    const keywords = native.keywords.map(text).filter(Boolean)
    if (keywordsRule?.valueProperty) linkedText(root, graph, context, keywordsRule.sourceProperty, keywordsRule.valueProperty,
      keywords, mode, 'keyword')
    else set(root, schema('keywords'), keywords, context, mode)
  }
  if (Array.isArray(native.researchAreas)) set(root, dc('subject'), native.researchAreas.map(text).filter(Boolean), context, mode)
  if (native.license !== undefined) setScalar(root, schema('license'), native.license ? { '@id': native.license } : null, context, mode)

  if (Array.isArray(native.authors)) {
    const linkIri = authorRule?.sourceProperty || schema('author')
    const nameIri = authorNameIri || schema('name')
    const byId = new Map(graph.map(entity => [entity['@id'], entity]))
    const old = read(root, linkIri, context).filter(isObject).map(ref => byId.get(ref['@id']) || ref).filter(isObject)
    const remote = native.authors.filter(author => text(author.name))
    const selected: NonNullable<Native['authors']> = mode === 'complete' ? remote : mode === 'remote-additions'
      ? [...old.map(entity => ({ name: text(read(entity, nameIri, context)[0]) })), ...remote]
      : [...remote, ...old.map(entity => ({ name: text(read(entity, nameIri, context)[0]) }))]
    const unique = new Map<string, (typeof selected)[number]>()
    for (const author of selected.filter(author => author.name)) {
      if (!unique.has(author.name.toLowerCase())) unique.set(author.name.toLowerCase(), author)
    }
    const used = new Set<JsonObject>()
    const references = [...unique.values()].map(author => {
      let entity = old.find(candidate => !used.has(candidate) &&
        text(read(candidate, nameIri, context)[0]).toLowerCase() === author.name.toLowerCase())
      if (!entity) { entity = { '@id': nextId(graph, 'author'), '@type': arpProfile ? 'author' : 'Person' }; graph.push(entity) }
      used.add(entity)
      const previous = text(read(entity, nameIri, context)[0])
      if (!text(read(entity, schema('name'), context)[0]) ||
        text(read(entity, schema('name'), context)[0]) === previous) {
        setScalar(entity, schema('name'), author.name, context, 'complete')
      }
      set(entity, nameIri, [author.name], context, 'complete')
      reverseLink(entity, linkIri, context, true)
      if (author.affiliation) set(entity, authorAffiliationIri || schema('affiliation'),
        [author.affiliation], context, 'complete')
      if (author.email) set(entity, schema('email'), [author.email], context, 'complete')
      if (author.orcid) {
        if (authorIdentifier) {
          set(entity, authorIdentifier.sourceProperty, [author.orcid], context, 'complete')
          if (authorIdentifier.schemeProperty) set(entity, authorIdentifier.schemeProperty, ['ORCID'], context, 'complete')
        } else set(entity, schema('identifier'), [author.orcid], context, 'complete')
      }
      return { '@id': entity['@id'] }
    })
    if (mode === 'complete') for (const entity of old.filter(candidate => !used.has(candidate))) {
      reverseLink(entity, linkIri, context, false)
    }
    set(root, linkIri, references, context, 'complete')
  }

  const byPath = new Map(resources.map(resource => [resource.path.replace(/^\.\//, ''), resource]))
  const localFiles = graph.filter(entity => hasType(entity, 'File'))
  if (mode === 'complete') {
    const removed = new Set(localFiles.map(entity => text(entity['@id']).replace(/^\.\//, ''))
      .filter(id => id && id !== 'ro-crate-metadata.json' && id !== 'ro-crate-preview.html' &&
        !/^https?:\/\//.test(id) && !byPath.has(id)))
    for (let index = graph.length - 1; index >= 0; index--) {
      const id = text(graph[index]['@id']).replace(/^\.\//, '')
      if (hasType(graph[index], 'File') && removed.has(id)) graph.splice(index, 1)
    }
    for (const entity of graph) {
      for (const key of Object.keys(entity).filter(key => expand(key, context) === schema('hasPart'))) {
        const retained = values(entity[key]).filter(value => !isObject(value) || !removed.has(text(value['@id']).replace(/^\.\//, '')))
        if (retained.length) entity[key] = retained.length === 1 ? retained[0] : retained
        else delete entity[key]
      }
    }
  }
  for (const entity of graph) {
    if (!hasType(entity, 'File')) continue
    const id = text(entity['@id']).replace(/^\.\//, '')
    const resource = byPath.get(id)
    if (!resource) continue
    if (typeof resource.title === 'string') setScalar(entity, schema('name'), resource.title, context, mode)
    if (typeof resource.description === 'string') setScalar(entity, schema('description'), resource.description, context, mode)
  }
  for (const resource of resources) {
    const id = resource.path.replace(/^\.\//, '')
    if (graph.some(entity => text(entity['@id']).replace(/^\.\//, '') === id)) continue
    const file: JsonObject = { '@id': id, '@type': 'File', name: resource.title || id.split('/').pop() || id }
    if (resource.description) file.description = resource.description
    graph.push(file)
    let parent = root
    let folder = ''
    for (const segment of id.split('/').slice(0, -1)) {
      folder += `${segment}/`
      let dataset = graph.find(entity => entity['@id'] === folder)
      if (!dataset) { dataset = { '@id': folder, '@type': 'Dataset', name: segment }; graph.push(dataset) }
      const links = read(parent, schema('hasPart'), context)
      if (!links.some(link => isObject(link) && link['@id'] === folder)) {
        set(parent, schema('hasPart'), [{ '@id': folder }], context, 'remote-additions')
      }
      parent = dataset
    }
    set(parent, schema('hasPart'), [{ '@id': id }], context, 'remote-additions')
  }
  crate['@graph'] = graph
  return crate
}
