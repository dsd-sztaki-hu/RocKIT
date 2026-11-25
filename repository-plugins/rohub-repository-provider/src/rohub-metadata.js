// Copyright (C) 2026 SZTAKI. SPDX-License-Identifier: Apache-2.0
const jsonld = require('jsonld')

const schema = name => [`https://schema.org/${name}`, `http://schema.org/${name}`]
const P = {
  title: ['http://purl.org/dc/terms/title', ...schema('name'), 'http://xmlns.com/foaf/0.1/name'],
  name: [...schema('name'), 'http://xmlns.com/foaf/0.1/name', 'http://purl.org/dc/terms/title'],
  description: [...schema('description'), 'http://purl.org/dc/terms/description'],
  author: [...schema('author'), 'http://purl.org/dc/terms/creator'],
  keywords: [...schema('keywords'), 'https://dataverse.org/schema/citation/keyword'], license: [...schema('license'), 'http://purl.org/dc/terms/license'],
  areas: ['http://purl.org/dc/terms/subject', ...schema('discipline')],
  email: [...schema('email'), 'http://xmlns.com/foaf/0.1/mbox', 'https://dataverse.org/schema/citation/authorEmail'],
  identifier: [...schema('identifier'), 'http://purl.org/dc/terms/identifier', 'https://dataverse.org/schema/citation/authorIdentifier'],
  affiliation: [...schema('affiliation'), 'https://dataverse.org/schema/citation/authorAffiliation'],
}
const values = (node, predicates) => predicates.flatMap(p => node?.[p] || [])
const has = (node, predicates) => predicates.some(p => Object.hasOwn(node || {}, p))
const text = value => typeof value === 'string' ? value.trim() : ''
const meaningful = value => {
  const content = typeof value === 'string' ? value.replace(/<[^>]*>/g, '').replace(/&nbsp;|&#160;/gi, ' ').trim() : ''
  return Boolean(content) && !['null', 'undefined'].includes(content.toLowerCase())
}
const nameKey = value => text(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).sort().join(' ')
const urlKey = value => { try { const u = new URL(value); return `${u.host}${u.pathname}`.replace(/\/+$/, '').toLowerCase() } catch { return text(value).toLowerCase() } }
const orcid = value => {
  const match = /^(?:https?:\/\/orcid.org\/)?(\d{4}-\d{4}-\d{4}-[\dX]{4})$/i.exec(text(value))
  return match ? `https://orcid.org/${match[1].toUpperCase()}` : undefined
}
const list = payload => Array.isArray(payload) ? payload : Array.isArray(payload?.results) ? payload.results : undefined

async function readCrateMetadata(crate, { documentLoader, includeAuthors = true } = {}) {
  if (!crate?.['@context'] || !Array.isArray(crate['@graph'])) throw new Error('ROHub metadata mapping requires a valid RO-Crate @context and @graph.')
  const marker = 'urn:rockit:metadata-source'
  const document = JSON.parse(JSON.stringify(crate))
  for (const node of document['@graph']) {
    node[marker] = node['@id']
    for (const [key, value] of Object.entries(node)) {
      if (!key.startsWith('@') && (value === null || (Array.isArray(value) && !value.length))) node[key] = { '@id': 'urn:rockit:explicit-empty' }
    }
  }
  const cache = new Map(), loader = documentLoader || jsonld.documentLoaders.node({ timeout: 20000 })
  // This is a projection onto supported native fields, not a graph rewrite.
  // Profiles may include unmapped terms, which JSON-LD normally ignores. Strict
  // safe mode rejects those terms even when the fields we need are valid.
  const expanded = await jsonld.expand(document, { base: 'https://rockit.invalid/workspace/', safe: false,
    documentLoader: url => { if (!cache.has(url)) cache.set(url, loader(url)); return cache.get(url) } })
  const nodes = new Map(expanded.map(n => [n['@id'], n]))
  const sources = new Map(expanded.flatMap(n => (n[marker] || []).map(v => [v['@value'], n])))
  const descriptor = crate['@graph'].find(n => n['@id']?.replace(/^\.\//, '') === 'ro-crate-metadata.json')
  const root = sources.get(descriptor?.about?.['@id'] || './')
  if (!root) throw new Error('Could not identify the crate’s root dataset.')
  for (const node of expanded) for (const [key, value] of Object.entries(node)) {
    if (Array.isArray(value)) node[key] = value.filter(v => v['@id'] !== 'urn:rockit:explicit-empty')
  }
  const resolve = value => value?.['@id'] ? nodes.get(value['@id']) || value : value
  const literal = (value, predicates = P.name) => {
    if (typeof value?.['@value'] === 'string') return value['@value'].trim()
    const node = resolve(value)
    return values(node, predicates).map(v => text(v['@value'])).filter(Boolean).join('\n\n')
  }
  const strings = (node, predicates) => values(node, predicates).map(v => literal(v)).filter(Boolean)
  const keywordText = value => {
    if (typeof value?.['@value'] === 'string') return value['@value'].trim()
    const node = resolve(value)
    // The entity's display name and its term are alternatives, not parts of
    // one keyword. Joining both turns a named term into "Cica Cica".
    return strings(node, ['https://dataverse.org/schema/citation/keywordValue'])[0] || strings(node, P.name)[0] || ''
  }
  const uniqueKeywords = source => [...new Map(source.map(keywordText).filter(Boolean)
    .map(value => [value.normalize('NFKC').toLowerCase(), value])).values()]
  const descriptiveText = node => [...new Set(values(node, P.description).map(v => literal(v, [
    ...schema('text'), ...schema('value'), 'https://dataverse.org/schema/citation/dsDescriptionValue', ...P.name,
  ])).filter(Boolean))].join('\n\n')
  const people = includeAuthors ? values(root, P.author).map(value => {
    const node = resolve(value)
    const organization = (node['@type'] || [])
      .some(v => [...schema('Organization'), 'http://xmlns.com/foaf/0.1/Organization'].includes(v))
    const name = strings(node, P.name)[0] || [...strings(node, schema('givenName')), ...strings(node, schema('familyName'))].join(' ')
    if (!name) throw new Error('A root-dataset author has no mapped name. Add the person’s name before updating ROHub.')
    const emailValue = values(node, P.email).map(v => v['@value'] || v['@id']).find(Boolean)
    const email = emailValue ? String(emailValue).replace(/^mailto:/, '').trim() : undefined
    const identity = [node['@id'], ...values(node, P.identifier).flatMap(v => [v['@value'], v['@id'], literal(v, schema('value'))])].map(orcid).find(Boolean)
    return { name, ...(organization ? { type: 'Organization' } : { type: 'Person' }),
      ...(email ? { email } : {}), ...(identity ? { orcid: identity } : {}),
      ...(strings(node, P.affiliation)[0] ? { affiliation: strings(node, P.affiliation)[0] } : {}) }
  }) : []
  const licenses = values(root, P.license).map(v => values(resolve(v), schema('url')).map(x => x['@id'] || x['@value']).find(Boolean) || v['@id'] || literal(v)).filter(Boolean)
  if (licenses.length > 1) throw new Error('ROHub supports one native licence. Select one licence in the root dataset before updating.')
  const files = new Map([...sources].map(([sourceId, node]) => [sourceId, {
    ...(has(node, P.name) ? { title: strings(node, P.name)[0] || '' } : {}),
    ...(has(node, P.description) ? { description: descriptiveText(node) } : {}),
  }]))
  // Citation's title is the dataset title; schema:name can be a UI label such
  // as "./". Keep all known titles for import discovery, but prefer citation.
  const titles = strings(root, P.title)
  const title = titles.find(value => meaningful(value) && value !== './') || ''
  return {
    titles, descriptions: values(root, P.description).map(v => literal(v, [
      ...schema('text'), ...schema('value'), 'https://dataverse.org/schema/citation/dsDescriptionValue', ...P.name,
    ])).filter(Boolean),
    ...(has(root, P.title) ? { title } : {}),
    ...(has(root, P.description) ? { description: descriptiveText(root) } : {}),
    ...(includeAuthors && has(root, P.author) ? { authors: people } : {}),
    ...(has(root, P.keywords) ? { keywords: uniqueKeywords(values(root, P.keywords)) } : {}),
    ...(has(root, P.license) ? { license: licenses[0] || null } : {}),
    ...(has(root, P.areas) ? { researchAreas: strings(root, P.areas) } : {}), files,
  }
}

function authorsFromApi(payload) {
  const entries = list(payload)
  if (!entries) throw new Error('ROHub returned an invalid author list.')
  return entries.map(entry => {
    const user = entry.agent || entry.user || entry
    const identifier = user.identifier || user.id
    if (!identifier) throw new Error('ROHub returned an author without a user ID.')
    return { ...user, identifier, name: user.display_name || user.name || user.username || '',
      email: user.email || (user.username?.includes('@') ? user.username : undefined),
      orcid: orcid(user.orcid_identifier || user.username) }
  })
}
function keywordsFromApi(payload) {
  const entries = list(payload) || (Array.isArray(payload?.value) ? payload.value : undefined)
  if (!entries) throw new Error('ROHub returned an invalid keyword list.')
  const result = entries.flatMap(entry => {
    if (typeof entry === 'string') return [entry]
    if (Array.isArray(entry?.keywords)) return entry.keywords
    return [entry?.value]
  })
  if (result.some(v => typeof v !== 'string')) throw new Error('ROHub returned an invalid keyword value.')
  return result
}
const sameSet = (left, right) => JSON.stringify([...new Set(left)].sort()) === JSON.stringify([...new Set(right)].sort())
const sameAuthors = (left, right) => JSON.stringify(left.map(v => v.identifier)) === JSON.stringify(right.map(v => v.identifier))
const personMatches = (local, remote) => {
  const remoteOrcid = orcid(remote.orcid || remote.orcid_identifier || remote.username)
  if (local.orcid && remoteOrcid) return local.orcid === remoteOrcid
  if (local.email) return local.email.toLowerCase() === text(remote.email || remote.username).toLowerCase()
  return !local.orcid && nameKey(local.name) === nameKey(remote.name || remote.display_name)
}

module.exports = { readCrateMetadata, meaningful, authorsFromApi, keywordsFromApi, nameKey, urlKey, orcid, sameSet, sameAuthors, personMatches }
