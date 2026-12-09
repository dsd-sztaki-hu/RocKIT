// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
const text = value => typeof value === 'string' && value.trim() ? value.trim() : undefined
const list = value => value == null ? [] : Array.isArray(value) ? value : [value]
const contributorRoles = new Set([
  'contactperson', 'datacollector', 'datacurator', 'datamanager', 'distributor',
  'editor', 'hostinginstitution', 'producer', 'projectleader', 'projectmanager',
  'projectmember', 'registrationagency', 'registrationauthority', 'relatedperson',
  'researcher', 'researchgroup', 'rightsholder', 'sponsor', 'supervisor',
  'translator', 'workpackageleader', 'other',
])
const relationTypes = new Set([
  'iscitedby', 'cites', 'issupplementto', 'issupplementedby', 'iscontinuedby',
  'continues', 'isdescribedby', 'describes', 'hasmetadata', 'ismetadatafor',
  'hasversion', 'isversionof', 'isnewversionof', 'ispreviousversionof',
  'ispartof', 'haspart', 'ispublishedin', 'isreferencedby', 'references',
  'isdocumentedby', 'documents', 'iscompiledby', 'compiles', 'isvariantformof',
  'isoriginalformof', 'isidenticalto', 'isreviewedby', 'reviews', 'isderivedfrom',
  'issourceof', 'isrequiredby', 'requires', 'isobsoletedby', 'obsoletes',
  'istranslationof', 'hastranslation', 'iscollectedby', 'collects', 'other',
])
const identifierSchemes = new Set([
  'ark', 'arxiv', 'ads', 'doi', 'ean13', 'eissn', 'handle', 'igsn', 'isbn',
  'isni', 'issn', 'istc', 'lissn', 'lsid', 'pmid', 'purl', 'upc', 'url', 'urn', 'w3id',
])

/** Convert the selected Zenodo crosswalk's output and optional form entries to InvenioRDM metadata. */
function prepareInvenioMetadata(mapped = {}, form = {}) {
  const source = object(mapped) || {}
  const title = text(form.title) || text(source.title)
  const publicationDate = text(form.publicationDate) || text(source.publication_date)
  const sourceType = object(source.resource_type)?.id || source.resource_type ||
    (source.upload_type === 'publication' && text(source.publication_type)
      ? `publication-${source.publication_type}`
      : source.upload_type === 'image' && text(source.image_type)
        ? `image-${source.image_type}` : source.upload_type)
  const resourceTypeId = text(form.resourceTypeId) || text(sourceType)
  const mappedCreatorText = Array.isArray(source.creators)
    ? source.creators.map(creatorDisplayName).filter(Boolean).join('\n') : ''
  const creators = text(form.creatorsText) && text(form.creatorsText) !== mappedCreatorText
    ? form.creatorsText.split(/\r?\n/).map(line => creatorFromName(line)).filter(Boolean)
    : Array.isArray(source.creators) ? source.creators.map(creatorFromMapped).filter(Boolean) : []

  const missing = []
  if (!title) missing.push('title')
  if (!publicationDate) missing.push('publication date')
  if (!resourceTypeId) missing.push('resource type ID')
  if (!creators.length) missing.push('at least one creator')
  if (missing.length) {
    throw new Error(`The InvenioRDM export needs ${missing.join(', ')}. Enter them in the export form or choose a compatible crosswalk.`)
  }

  const metadata = {
    title,
    publication_date: publicationDate,
    resource_type: { id: resourceTypeId },
    creators,
  }
  const description = text(form.description) || text(source.description)
  if (description) metadata.description = description
  const contributors = mappedContributors(source.contributors)
  if (contributors.length) metadata.contributors = contributors
  const subjects = mappedSubjects(source)
  if (subjects.length) metadata.subjects = subjects
  const dates = mappedDates(source.dates)
  if (dates.length) metadata.dates = dates
  const references = (Array.isArray(source.references) ? source.references : [source.references])
    .map(value => text(value) || text(object(value)?.reference))
    .filter(Boolean)
    .map(reference => ({ reference }))
  if (references.length) metadata.references = references
  const { related, alternate } = mappedIdentifiers(source.related_identifiers)
  if (related.length) metadata.related_identifiers = related
  if (alternate.length) metadata.identifiers = alternate
  const locations = mappedLocations(source.locations)
  if (locations.length) metadata.locations = { features: locations }
  const additionalDescriptions = [
    [source.notes, 'other'], [source.method, 'methods'],
  ].filter(([value]) => !!text(value))
    .map(([value, type]) => ({ description: text(value), type: { id: type } }))
  if (additionalDescriptions.length) metadata.additional_descriptions = additionalDescriptions
  const language = text(source.language) || text(object(source.language)?.id)
  if (language && /^[a-z]{3}$/i.test(language)) metadata.languages = [{ id: language.toLowerCase() }]
  const version = text(source.version)
  if (version) metadata.version = version
  const publisher = text(source.publisher)
  if (publisher) metadata.publisher = publisher
  const licenseId = normalizedLicenseId(form.licenseId) || normalizedLicenseId(source.license)
  if (licenseId) metadata.rights = [{ id: licenseId }]
  return metadata
}

function normalizedLicenseId(value) {
  const raw = text(value) || text(object(value)?.id) || text(object(value)?.['@id'])
  if (!raw) return undefined
  const license = raw.match(/creativecommons\.org\/licenses\/([^/]+)\/([\d.]+)/i)
  if (license) return `cc-${license[1].toLowerCase()}-${license[2]}`
  const publicDomain = raw.match(/creativecommons\.org\/publicdomain\/zero\/([\d.]+)/i)
  if (publicDomain) return `cc0-${publicDomain[1]}`
  if (raw === 'cc-by') return 'cc-by-4.0'
  if (raw === 'cc-zero') return 'cc0-1.0'
  return raw
}

function mappedContributors(value) {
  return list(value).map(row => {
    const source = object(row)
    const role = (text(object(source?.role)?.id) || text(source?.type) || '')
      .replace(/[^a-z0-9]/gi, '').toLowerCase()
    const organizational = new Set([
      'hostinginstitution', 'registrationagency', 'registrationauthority', 'researchgroup',
    ])
    const contributor = creatorFromMapped(source && organizational.has(role) && !source.person_or_org
      ? { ...source, type: 'organizational' } : row)
    return contributor && contributorRoles.has(role)
      ? { ...contributor, role: { id: role } } : undefined
  }).filter(Boolean)
}

function mappedIdentifiers(value) {
  const related = []
  const alternate = []
  for (const entry of list(value)) {
    const row = object(entry)
    if (!row) continue
    const parsed = identifierAndScheme(row.identifier, row.scheme)
    if (!parsed) continue
    const relation = (text(row.relation) || text(object(row.relation_type)?.id) || 'other')
      .replace(/[^a-z0-9]/gi, '').toLowerCase()
    if (relation === 'isalternateidentifier') {
      alternate.push(parsed)
    } else {
      related.push({ ...parsed, relation_type: { id: relationTypes.has(relation) ? relation : 'other' } })
    }
  }
  return { related, alternate }
}

function identifierAndScheme(value, explicitScheme) {
  const raw = text(value)
  if (!raw) return undefined
  let identifier = raw
  let scheme = text(explicitScheme)?.toLowerCase()
  if (!scheme) {
    if (/^(?:doi:|https?:\/\/(?:dx\.)?doi\.org\/)/i.test(raw)) {
      scheme = 'doi'
      identifier = raw.replace(/^(?:doi:|https?:\/\/(?:dx\.)?doi\.org\/)/i, '')
    } else if (/^10\.\d{4,9}\//.test(raw)) {
      scheme = 'doi'
    } else if (/^https?:\/\/hdl\.handle\.net\//i.test(raw)) {
      scheme = 'handle'
      identifier = raw.replace(/^https?:\/\/hdl\.handle\.net\//i, '')
    } else if (/^hdl:/i.test(raw)) {
      scheme = 'handle'
      identifier = raw.slice(4)
    } else if (/^ark:/i.test(raw)) {
      scheme = 'ark'
    } else if (/^urn:/i.test(raw)) {
      scheme = 'urn'
    } else if (/^https?:\/\//i.test(raw)) {
      scheme = 'url'
    }
  }
  if (scheme === 'doi') identifier = identifier.replace(/^(?:doi:|https?:\/\/(?:dx\.)?doi\.org\/)/i, '')
  if (scheme === 'handle') identifier = identifier.replace(/^(?:hdl:|https?:\/\/hdl\.handle\.net\/)/i, '')
  return scheme && identifierSchemes.has(scheme) ? { identifier, scheme } : undefined
}

function mappedLocations(value) {
  return list(value).map(entry => {
    const row = object(entry)
    if (!row) return undefined
    const place = text(row.place)
    const description = text(row.description)
    const lat = Number(row.lat)
    const lon = Number(row.lon)
    const coordinates = row.lat != null && row.lon != null &&
      Number.isFinite(lat) && Number.isFinite(lon) &&
      lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180
      ? { geometry: { type: 'Point', coordinates: [lon, lat] } } : {}
    return place || description || coordinates.geometry
      ? { ...(place ? { place } : {}), ...(description ? { description } : {}), ...coordinates }
      : undefined
  }).filter(Boolean)
}

function mappedSubjects(source) {
  const result = []
  const seen = new Set()
  const add = value => {
    const subject = text(value)
    if (subject && !seen.has(subject.toLowerCase())) {
      seen.add(subject.toLowerCase())
      result.push({ subject })
    }
  }
  const keywords = Array.isArray(source.keywords) ? source.keywords : [source.keywords]
  for (const keyword of keywords) add(keyword)
  if (Array.isArray(source.subjects)) {
    for (const entry of source.subjects) {
      add(text(entry) || text(object(entry)?.term) || text(object(entry)?.subject))
    }
  }
  return result
}

function mappedDates(value) {
  if (!Array.isArray(value)) return []
  const allowedTypes = new Set([
    'accepted', 'available', 'collected', 'copyrighted', 'created', 'issued',
    'other', 'submitted', 'updated', 'valid', 'withdrawn',
  ])
  return value.map(entry => {
    const row = object(entry)
    if (!row) return undefined
    const type = (text(row.type) || text(object(row.type)?.id) || '').toLowerCase()
    const start = text(row.start)
    const end = text(row.end)
    const date = text(row.date) || (start && end && start !== end ? `${start}/${end}` : start || end)
    if (!date || !allowedTypes.has(type)) return undefined
    const description = text(row.description)
    return { date, type: { id: type }, ...(description ? { description } : {}) }
  }).filter(Boolean)
}

function creatorFromMapped(value) {
  const row = object(value)
  if (!row) return typeof value === 'string' ? creatorFromName(value) : undefined
  const person = object(row.person_or_org)
  const name = text(row.name) || text(person?.name)
  const result = person?.type === 'organizational' && text(person.name)
    ? { person_or_org: { type: 'organizational', name: person.name.trim() } }
    : person?.type === 'personal' && text(person.given_name) && text(person.family_name)
      ? { person_or_org: { type: 'personal', given_name: person.given_name.trim(), family_name: person.family_name.trim() } }
      : row.type === 'organizational' || row.type === 'organization'
        ? name ? { person_or_org: { type: 'organizational', name } } : undefined
        : creatorFromName(name)
  if (!result) return undefined
  const affiliations = list(row.affiliations).map(entry => text(object(entry)?.name)).filter(Boolean)
  const affiliation = text(row.affiliation)
  if (affiliation) affiliations.push(affiliation)
  if (affiliations.length && result.person_or_org.type === 'personal') {
    result.affiliations = [...new Set(affiliations)].map(name => ({ name }))
  }
  const identifiers = list(person?.identifiers).filter(entry =>
    ['orcid', 'gnd', 'isni', 'ror'].includes(text(object(entry)?.scheme)?.toLowerCase()) &&
    !!text(object(entry)?.identifier))
    .map(entry => ({ scheme: entry.scheme.toLowerCase(), identifier: entry.identifier.trim() }))
  const orcid = text(row.orcid)?.replace(/^https?:\/\/orcid\.org\//i, '')
  if (orcid && !identifiers.some(entry => entry.scheme === 'orcid')) {
    identifiers.push({ scheme: 'orcid', identifier: orcid })
  }
  const gnd = text(row.gnd)
  if (gnd && !identifiers.some(entry => entry.scheme === 'gnd')) {
    identifiers.push({ scheme: 'gnd', identifier: gnd })
  }
  if (identifiers.length) result.person_or_org.identifiers = identifiers
  return result
}

function creatorDisplayName(value) {
  if (typeof value === 'string') return value.trim()
  const row = object(value)
  if (!row) return ''
  const person = object(row.person_or_org) || row
  const name = text(person.name) || text(row.name)
  if (person.type === 'organizational' || person.type === 'organization') {
    return name ? `Organization: ${name}` : ''
  }
  const given = text(person.given_name)
  const family = text(person.family_name)
  return given && family ? `${family}, ${given}` : name || ''
}

function creatorFromName(value) {
  const name = text(value)
  if (!name) return undefined
  if (/^organization:\s*/i.test(name)) {
    const organization = name.replace(/^organization:\s*/i, '').trim()
    return organization ? { person_or_org: { type: 'organizational', name: organization } } : undefined
  }
  const comma = name.indexOf(',')
  const familyName = comma > 0 ? name.slice(0, comma).trim() : name.split(/\s+/).at(-1)
  const givenName = comma > 0 ? name.slice(comma + 1).trim() : name.slice(0, name.length - familyName.length).trim()
  return givenName && familyName
    ? { person_or_org: { type: 'personal', given_name: givenName, family_name: familyName } }
    : undefined
}

function prepareInvenioAccess(mapped = {}, form = {}) {
  const source = object(mapped) || {}
  const right = text(form.accessRight) || text(source.access_right)
  if (!right) return undefined
  if (right === 'open' || right === 'public') {
    return { record: 'public', files: 'public' }
  }
  if (right === 'restricted' || right === 'closed') {
    return { record: 'public', files: 'restricted' }
  }
  if (right === 'private') {
    return { record: 'restricted', files: 'restricted' }
  }
  if (right === 'embargoed') {
    const until = text(form.embargoUntil) || text(source.embargo_date)
    if (!until) throw new Error('An embargo end date is required for embargoed InvenioRDM exports.')
    return { record: 'public', files: 'restricted', embargo: { active: true, until } }
  }
  throw new Error(`Unsupported InvenioRDM access right: ${right}.`)
}

module.exports = { prepareInvenioMetadata, prepareInvenioAccess }
