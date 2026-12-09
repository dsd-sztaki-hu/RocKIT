// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
const text = value => typeof value === 'string' && value.trim() ? value.trim() : undefined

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
  const licenseId = text(form.licenseId)
  if (licenseId) metadata.rights = [{ id: licenseId }]
  return metadata
}

function creatorFromMapped(value) {
  const row = object(value)
  if (!row) return typeof value === 'string' ? creatorFromName(value) : undefined
  const person = object(row.person_or_org)
  if (person?.type === 'organizational' && text(person.name)) {
    return { person_or_org: { type: 'organizational', name: person.name.trim() } }
  }
  if (person?.type === 'personal' && text(person.given_name) && text(person.family_name)) {
    return { person_or_org: { type: 'personal', given_name: person.given_name.trim(), family_name: person.family_name.trim() } }
  }
  const name = text(row.name)
  if (!name) return undefined
  const result = row.type === 'organizational' || row.type === 'organization'
    ? { person_or_org: { type: 'organizational', name } }
    : creatorFromName(name)
  if (!result) return undefined
  const affiliation = text(row.affiliation)
  if (affiliation && result.person_or_org.type === 'personal') {
    result.affiliations = [{ name: affiliation }]
  }
  const orcid = text(row.orcid)?.replace(/^https?:\/\/orcid\.org\//i, '')
  if (orcid && result.person_or_org.type === 'personal') {
    result.person_or_org.identifiers = [{ scheme: 'orcid', identifier: orcid }]
  }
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
