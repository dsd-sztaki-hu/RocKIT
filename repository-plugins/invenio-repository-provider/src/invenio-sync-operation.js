// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { createHash } = require('node:crypto')
const { InvenioCreateOperation } = require('./invenio-create-operation')
const { METADATA_FILE } = require('./invenio-upload-package')

const SYNC_MODES = new Set(['complete', 'remote-additions', 'local-additions'])

class InvenioSyncOperation extends InvenioCreateOperation {
  async execute(input, progress = { report() {} }) {
    const repository = input?.repository
    const target = input?.exportTarget
    const recordId = typeof target?.pid === 'string' ? target.pid.trim() : ''
    if (!repository || typeof repository !== 'object') {
      throw new Error('The InvenioRDM repository configuration is missing.')
    }
    if (!recordId || !this.safeMappingFile(target?.mappingFile)) {
      throw new Error('Select an existing InvenioRDM export before syncing it.')
    }
    if (target.repositoryId && target.repositoryId !== repository.id) {
      throw new Error('The selected InvenioRDM export belongs to another repository connection.')
    }
    if (!SYNC_MODES.has(input?.syncMode)) {
      throw new Error('Select a valid InvenioRDM synchronization mode.')
    }
    const rootUri = this.vscode.workspace.workspaceFolders?.[0]?.uri
    if (!rootUri) throw new Error('Open an RO-Crate workspace before syncing InvenioRDM.')
    const localCrate = await this.readCrate(rootUri)
    const mappingUri = this.vscode.Uri.joinPath(rootUri, '.rockit', target.mappingFile)
    const mapping = await this.readMapping(mappingUri)
    const client = this.clientFactory(repository)

    progress.report({ message: `Loading InvenioRDM record ${recordId}...` })
    const published = await client.hasPublishedRecord(recordId)
    const record = published ? await client.getRecord(recordId) : await client.getDraft(recordId)
    if (!record || typeof record.metadata !== 'object' || !record.metadata) {
      throw new Error('InvenioRDM did not return record metadata.')
    }
    const listing = published ? await client.listRecordFiles(recordId) : await client.listDraftFiles(recordId)
    const remoteFiles = this.normalizeRemoteFiles(listing)
    const metadataFile = remoteFiles.find(file => file.key === METADATA_FILE)
    if (metadataFile) progress.report({ message: `Downloading ${METADATA_FILE}...` })
    let remoteCrate
    if (metadataFile) {
      const bytes = await client.downloadFileContent(recordId, METADATA_FILE, published)
      if (metadataFile.checksum && !this.sameContent(bytes, metadataFile)) {
        throw new Error(`The downloaded InvenioRDM file '${METADATA_FILE}' failed its checksum check.`)
      }
      remoteCrate = this.parseRemoteCrate(bytes)
    } else {
      remoteCrate = this.emptyRemoteCrate(record, remoteFiles)
    }
    const inverted = Object.fromEntries(Object.entries(mapping).map(([local, remote]) => [remote, local]))
    const nextMapping = { ...mapping }
    let downloadedFileCount = 0
    let replacedFileCount = 0
    let keptLocalFileCount = 0

    for (const remote of remoteFiles.filter(file => file.key !== METADATA_FILE)) {
      const cratePath = this.remoteCratePath(remote.key, remoteCrate)
      const mappedPath = inverted[remote.key]
      const fallbackPath = remote.key.replace(/__/g, '/')
      const preferred = input.syncMode === 'remote-additions'
        ? mappedPath || fallbackPath : cratePath || mappedPath || fallbackPath
      const path = [preferred, cratePath, mappedPath, fallbackPath].find(candidate => this.safeRelativePath(candidate))
      if (!path) throw new Error(`InvenioRDM file '${remote.key}' has no safe workspace path.`)
      const uri = this.vscode.Uri.joinPath(rootUri, ...path.replace(/\\/g, '/').split('/'))
      let existing
      try { existing = await this.vscode.workspace.fs.readFile(uri) } catch { /* New file. */ }
      const unchanged = existing && this.sameContent(existing, remote)
      if (unchanged || (existing && input.syncMode === 'remote-additions')) {
        keptLocalFileCount += 1
      } else {
        progress.report({ message: `Downloading ${path}...` })
        const content = await client.downloadFileContent(recordId, remote.key, published)
        if (remote.checksum && !this.sameContent(content, remote)) {
          throw new Error(`The downloaded InvenioRDM file '${remote.key}' failed its checksum check.`)
        }
        await this.ensureParentFolders(rootUri, path)
        await this.vscode.workspace.fs.writeFile(uri, content)
        if (existing) replacedFileCount += 1
        else downloadedFileCount += 1
      }
      for (const [localId, filename] of Object.entries(nextMapping)) {
        if (filename === remote.key && localId !== path) delete nextMapping[localId]
      }
      nextMapping[path] = remote.key
    }
    if (metadataFile) nextMapping[METADATA_FILE] = METADATA_FILE
    await this.writeJson(mappingUri, nextMapping)
    progress.report({ message: 'Applying synchronized metadata in RocKIT...' })
    return {
      providerId: 'invenio', remoteId: recordId,
      state: published ? 'published' : 'draft',
      landingPage: record.links?.self_html || target.target,
      mappingFile: target.mappingFile,
      downloadedFileCount, replacedFileCount, keptLocalFileCount,
      metadataSource: input.syncMode,
      localCrate,
      remoteCrate: this.rewriteIds(remoteCrate, nextMapping),
      repositoryMetadata: this.legacyMetadata(record),
    }
  }

  safeMappingFile(value) {
    return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.json$/.test(value) &&
      !value.includes('..')
  }

  async readMapping(uri) {
    let parsed
    try { parsed = JSON.parse(new TextDecoder().decode(await this.vscode.workspace.fs.readFile(uri))) }
    catch (error) {
      throw new Error(`The InvenioRDM export mapping could not be read: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('The InvenioRDM export mapping is invalid.')
    }
    return Object.fromEntries(Object.entries(parsed).filter(([local, remote]) =>
      !!local && typeof remote === 'string' && !!remote))
  }

  normalizeRemoteFiles(payload) {
    if (!payload || !Array.isArray(payload.entries)) {
      throw new Error('InvenioRDM returned an invalid record file list.')
    }
    return payload.entries.map(file => {
      if (typeof file?.key !== 'string' || !file.key) {
        throw new Error('InvenioRDM returned a file without a key.')
      }
      return file
    })
  }

  parseRemoteCrate(bytes) {
    try {
      const crate = JSON.parse(new TextDecoder().decode(bytes))
      if (!Array.isArray(crate?.['@graph'])) throw new Error('Missing @graph array')
      return crate
    } catch (error) {
      throw new Error(`InvenioRDM returned an invalid ${METADATA_FILE}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  emptyRemoteCrate(record, files) {
    const metadata = record.metadata || {}
    const root = {
      '@id': './', '@type': 'Dataset',
      ...(typeof metadata.title === 'string' ? { name: metadata.title } : {}),
      ...(typeof metadata.description === 'string' ? { description: metadata.description } : {}),
      ...(typeof metadata.publication_date === 'string'
        ? { datePublished: metadata.publication_date } : {}),
    }
    const graph = [
      { '@id': METADATA_FILE, '@type': 'CreativeWork', about: { '@id': './' },
        conformsTo: { '@id': 'https://w3id.org/ro/crate/1.1' } },
      root,
    ]
    const parts = []
    for (const file of files) {
      if (file.key === METADATA_FILE) continue
      const path = file.key.replace(/__/g, '/')
      if (!this.safeRelativePath(path)) continue
      graph.push({ '@id': path, '@type': 'File', name: path.split('/').pop() })
      parts.push({ '@id': path })
    }
    if (parts.length) root.hasPart = parts
    return { '@context': 'https://w3id.org/ro/crate/1.1/context', '@graph': graph }
  }

  remoteCratePath(filename, crate) {
    const flatPath = filename.replace(/__/g, '/')
    const file = crate['@graph'].find(entity => {
      const types = Array.isArray(entity?.['@type']) ? entity['@type'] : [entity?.['@type']]
      const id = entity?.['@id']
      return types.includes('File') && typeof id === 'string' &&
        (id === flatPath || id.replace(/\//g, '__') === filename || entity.name === filename)
    })
    return file?.['@id']
  }

  safeRelativePath(value) {
    if (typeof value !== 'string') return false
    const normalized = value.replace(/\\/g, '/')
    return Boolean(normalized && !/[\u0000-\u001f:]/.test(normalized) &&
      !normalized.startsWith('/') &&
      normalized.split('/').every(part => part && part !== '.' && part !== '..' &&
        !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)))
  }

  async ensureParentFolders(rootUri, path) {
    const parts = path.replace(/\\/g, '/').split('/').slice(0, -1)
    let current = rootUri
    for (const part of parts) {
      current = this.vscode.Uri.joinPath(current, part)
      await this.vscode.workspace.fs.createDirectory(current)
    }
  }

  sameContent(content, remote) {
    if (typeof remote.checksum !== 'string' || !/^md5:[a-f0-9]{32}$/i.test(remote.checksum)) {
      return false
    }
    const bytes = Buffer.from(content.buffer, content.byteOffset, content.byteLength)
    return (remote.size == null || remote.size === bytes.length) &&
      createHash('md5').update(bytes).digest('hex') === remote.checksum.slice(4).toLowerCase()
  }

  rewriteIds(crate, mapping) {
    const inverted = Object.fromEntries(Object.entries(mapping)
      .filter(([local]) => this.safeRelativePath(local)).map(([local, remote]) => [remote, local]))
    const copy = JSON.parse(JSON.stringify(crate))
    const visit = value => {
      if (Array.isArray(value)) return value.forEach(visit)
      if (!value || typeof value !== 'object') return
      if (typeof value['@id'] === 'string' && inverted[value['@id']]) value['@id'] = inverted[value['@id']]
      Object.values(value).forEach(visit)
    }
    visit(copy)
    return copy
  }

  legacyMetadata(record) {
    const metadata = record.metadata
    const type = metadata.resource_type?.id || 'dataset'
    const result = {
      title: metadata.title,
      publication_date: metadata.publication_date,
      description: metadata.description,
      upload_type: type.startsWith('publication-') ? 'publication'
        : type.startsWith('image-') ? 'image' : type,
      creators: (metadata.creators || []).map(creator => {
        const person = creator.person_or_org || {}
        const name = person.type === 'organizational' ? person.name
          : [person.family_name, person.given_name].filter(Boolean).join(', ')
        return {
          name,
          ...(creator.affiliations?.[0]?.name ? { affiliation: creator.affiliations[0].name } : {}),
          ...(person.identifiers?.find(item => item.scheme === 'orcid')?.identifier
            ? { orcid: person.identifiers.find(item => item.scheme === 'orcid').identifier } : {}),
        }
      }).filter(creator => creator.name),
      keywords: (metadata.subjects || []).map(item => item.subject).filter(Boolean),
    }
    const contributors = (metadata.contributors || []).map(contributor => {
      const person = contributor.person_or_org || {}
      const name = person.type === 'organizational' ? person.name
        : [person.family_name, person.given_name].filter(Boolean).join(', ')
      return name ? {
        name, type: contributor.role?.id,
        ...(contributor.affiliations?.[0]?.name ? { affiliation: contributor.affiliations[0].name } : {}),
      } : undefined
    }).filter(Boolean)
    if (contributors.length) result.contributors = contributors
    if (Array.isArray(metadata.dates)) result.dates = metadata.dates.map(item => ({
      date: item.date, type: item.type?.id, description: item.description,
    }))
    if (Array.isArray(metadata.references)) {
      result.references = metadata.references.map(item => item.reference).filter(Boolean)
    }
    if (Array.isArray(metadata.related_identifiers)) {
      result.related_identifiers = metadata.related_identifiers.map(item => ({
        identifier: item.identifier, scheme: item.scheme, relation: item.relation_type?.id,
      }))
    }
    if (Array.isArray(metadata.identifiers)) {
      result.related_identifiers = [
        ...(result.related_identifiers || []),
        ...metadata.identifiers.map(item => ({
          identifier: item.identifier, scheme: item.scheme, relation: 'isAlternateIdentifier',
        })),
      ]
    }
    if (Array.isArray(metadata.locations?.features)) {
      result.locations = metadata.locations.features.map(item => ({
        place: item.place, description: item.description,
        ...(item.geometry?.type === 'Point' && Array.isArray(item.geometry.coordinates)
          ? { lon: item.geometry.coordinates[0], lat: item.geometry.coordinates[1] } : {}),
      }))
    }
    for (const item of metadata.additional_descriptions || []) {
      if (item.type?.id === 'methods') result.method = item.description
      else if (item.type?.id === 'other') result.notes = item.description
    }
    if (type.startsWith('publication-')) result.publication_type = type.slice('publication-'.length)
    if (type.startsWith('image-')) result.image_type = type.slice('image-'.length)
    if (metadata.version) result.version = metadata.version
    if (metadata.publisher) result.publisher = metadata.publisher
    if (metadata.languages?.[0]?.id) result.language = metadata.languages[0].id
    if (metadata.rights?.[0]?.id) result.license = metadata.rights[0].id
    const access = record.access || {}
    result.access_right = access.record === 'restricted' ? 'closed'
      : access.files === 'restricted' ? access.embargo?.active ? 'embargoed' : 'restricted' : 'open'
    if (access.embargo?.until) result.embargo_date = access.embargo.until
    return result
  }
}

module.exports = { SYNC_MODES, InvenioSyncOperation }
