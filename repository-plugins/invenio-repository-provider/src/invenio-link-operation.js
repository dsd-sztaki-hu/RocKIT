// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { randomBytes } = require('node:crypto')
const { InvenioSyncOperation } = require('./invenio-sync-operation')
const { METADATA_FILE } = require('./invenio-upload-package')
const { invenioRecordId } = require('./invenio-record-url')
const { normalizeBaseUrl } = require('./invenio-client')

class InvenioLinkOperation extends InvenioSyncOperation {
  constructor(options) {
    super(options)
    this.randomId = options.randomId || (() => randomBytes(8).toString('hex'))
  }

  async execute(input, progress = { report() {} }) {
    const repository = input?.repository
    if (!repository || typeof repository !== 'object') {
      throw new Error('The InvenioRDM repository configuration is missing.')
    }
    const recordId = invenioRecordId(input?.datasetUrl, repository.baseUrl)
    if (!recordId) throw new Error('Enter an InvenioRDM record or upload URL from this repository.')
    if (!['preview', 'link'].includes(input?.mode)) {
      throw new Error("The InvenioRDM link mode must be either 'preview' or 'link'.")
    }
    const rootUri = this.vscode.workspace.workspaceFolders?.[0]?.uri
    if (!rootUri) throw new Error('Open an RO-Crate workspace before linking to InvenioRDM.')
    const crate = await this.readCrate(rootUri)
    const client = this.clientFactory(repository)
    progress.report({ message: `Loading InvenioRDM record ${recordId}...` })
    const published = await client.hasPublishedRecord(recordId)
    const record = published ? await client.getRecord(recordId) : await client.getDraft(recordId)
    if (!record || !record.metadata || typeof record.metadata !== 'object') {
      throw new Error('InvenioRDM did not return record metadata.')
    }
    const localDatasetTitle = this.rootTitle(crate)
    const remoteDatasetTitle = typeof record.metadata.title === 'string' ? record.metadata.title : undefined
    if (input.mode === 'preview') {
      return {
        providerId: 'invenio', remoteId: recordId,
        localDatasetTitle, remoteDatasetTitle,
        titleMismatch: this.normalizeTitle(localDatasetTitle) !== this.normalizeTitle(remoteDatasetTitle),
      }
    }

    const listing = published ? await client.listRecordFiles(recordId) : await client.listDraftFiles(recordId)
    const remoteFiles = this.normalizeRemoteFiles(listing)
    const remoteNames = new Set(remoteFiles.map(file => file.key))
    const mapping = { [METADATA_FILE]: remoteNames.has(METADATA_FILE) ? METADATA_FILE : '' }
    const files = crate['@graph'].filter(entity => {
      const types = Array.isArray(entity?.['@type']) ? entity['@type'] : [entity?.['@type']]
      return types.includes('File')
    })
    const localPaths = [...new Set(files.map(entity => this.localFilePath(entity)).filter(Boolean))]
      .sort((left, right) => left.localeCompare(right))
    const names = this.uploadPackage.buildInvenioFilenameMap(localPaths)
    for (const entity of files) {
      const id = entity?.['@id']
      const path = this.localFilePath(entity)
      if (typeof id !== 'string' || !path) continue
      const filename = names.get(path)
      mapping[id] = filename && remoteNames.has(filename) ? filename : ''
    }
    const mappingFileName = await this.existingMappingFile(rootUri, repository, recordId) ||
      `invenio-${recordId}-${this.randomId()}-mapping.json`
    const rockitUri = this.vscode.Uri.joinPath(rootUri, '.rockit')
    await this.vscode.workspace.fs.createDirectory(rockitUri)
    await this.writeJson(this.vscode.Uri.joinPath(rockitUri, mappingFileName), mapping)
    const target = record.links?.self_html ||
      `${normalizeBaseUrl(repository.baseUrl)}/${published ? 'records' : 'uploads'}/${encodeURIComponent(recordId)}`
    const logUri = this.vscode.Uri.joinPath(rockitUri, 'export-log.json')
    let entries = []
    try {
      const parsed = JSON.parse(new TextDecoder().decode(await this.vscode.workspace.fs.readFile(logUri)))
      if (Array.isArray(parsed)) entries = parsed
    } catch { /* No export log exists yet. */ }
    entries.push({
      pid: recordId, target, repository: normalizeBaseUrl(repository.baseUrl),
      repositoryId: repository.id, mappingFile: mappingFileName,
      crosswalkFile: input?.crosswalkId, syncType: 'update',
      remoteState: published ? 'published' : 'draft', status: 'success',
      lastSuccessfulActionAt: this.now().toISOString(),
      datasetName: localDatasetTitle || remoteDatasetTitle,
    })
    await this.writeJson(logUri, entries)
    const unmappedEntityIds = Object.entries(mapping)
      .filter(([, filename]) => !filename).map(([id]) => id)
    return {
      providerId: 'invenio', remoteId: recordId, target,
      repository: normalizeBaseUrl(repository.baseUrl), repositoryId: repository.id,
      mappingFileName, mappedEntityCount: Object.keys(mapping).length - unmappedEntityIds.length,
      unmappedEntityIds, datasetName: localDatasetTitle || remoteDatasetTitle,
    }
  }

  localFilePath(entity) {
    const id = entity?.['@id']
    const path = this.uploadPackage.workspacePath(id)
    if (path) return path
    const name = typeof entity?.name === 'string' ? entity.name.trim() : ''
    if (!name || name.includes('/') || name.includes('\\')) return undefined
    const directory = typeof entity.directoryLabel === 'string' ? entity.directoryLabel : ''
    return this.uploadPackage.normalizePackagePath(directory ? `${directory}/${name}` : name)
  }

  rootTitle(crate) {
    const root = crate['@graph'].find(entity => entity?.['@id'] === './')
    return typeof root?.title === 'string' ? root.title
      : typeof root?.name === 'string' ? root.name : undefined
  }

  normalizeTitle(value) {
    return (value || '').trim().replace(/\s+/g, ' ').toLowerCase()
  }

  async existingMappingFile(rootUri, repository, recordId) {
    try {
      const uri = this.vscode.Uri.joinPath(rootUri, '.rockit', 'export-log.json')
      const entries = JSON.parse(new TextDecoder().decode(await this.vscode.workspace.fs.readFile(uri)))
      if (!Array.isArray(entries)) return undefined
      const base = normalizeBaseUrl(repository.baseUrl)
      return entries.filter(entry => entry?.pid === recordId && this.safeMappingFile(entry.mappingFile) &&
        (entry.repositoryId ? entry.repositoryId === repository.id : entry.repository === base))
        .sort((a, b) => (b.lastSuccessfulActionAt || '').localeCompare(a.lastSuccessfulActionAt || ''))[0]?.mappingFile
    } catch { return undefined }
  }
}

module.exports = { InvenioLinkOperation }
