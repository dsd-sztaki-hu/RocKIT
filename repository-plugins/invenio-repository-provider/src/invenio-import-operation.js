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
const { withRepositoryInput } = require('./repository-progress')

class InvenioImportOperation extends InvenioSyncOperation {
  constructor(options) {
    super(options)
    this.randomId = options.randomId || (() => randomBytes(8).toString('hex'))
  }

  async execute(input, progress = { report() {} }) {
    const repository = input?.repository
    if (!repository || typeof repository !== 'object') {
      throw new Error('The InvenioRDM repository configuration is missing.')
    }
    const recordId = invenioRecordId(input?.recordUrl, repository.baseUrl)
    if (!recordId) {
      throw new Error('Enter an InvenioRDM record or upload URL from this repository.')
    }
    const parentUri = input?.targetParentUri
      ? typeof input.targetParentUri === 'string'
        ? this.vscode.Uri.parse(input.targetParentUri) : input.targetParentUri
      : (await withRepositoryInput(progress, () => this.vscode.window.showOpenDialog({
          title: 'Select Import Folder', openLabel: 'Import Here',
          canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
        })))?.[0]
    if (!parentUri) return { cancelled: true }

    const client = this.clientFactory(repository)
    progress.report({ message: `Loading InvenioRDM record ${recordId}...` })
    const published = await client.hasPublishedRecord(recordId)
    const record = published ? await client.getRecord(recordId) : await client.getDraft(recordId)
    if (!record || !record.metadata || typeof record.metadata !== 'object') {
      throw new Error('InvenioRDM did not return record metadata.')
    }
    const listing = published ? await client.listRecordFiles(recordId) : await client.listDraftFiles(recordId)
    const remoteFiles = this.normalizeRemoteFiles(listing)
    const metadataFile = remoteFiles.find(file => file.key === METADATA_FILE)
    let uploadedCrate
    if (metadataFile) {
      const bytes = await client.downloadFileContent(recordId, METADATA_FILE, published)
      if (metadataFile.checksum && !this.sameContent(bytes, metadataFile)) {
        throw new Error(`The downloaded InvenioRDM file '${METADATA_FILE}' failed its checksum check.`)
      }
      uploadedCrate = this.parseRemoteCrate(bytes)
    }
    const crate = uploadedCrate || this.emptyRemoteCrate(record, remoteFiles)
    const targetUri = await this.uniqueImportDirectory(parentUri, recordId)
    const mapping = { [METADATA_FILE]: METADATA_FILE }
    const usedPaths = new Set([METADATA_FILE])

    for (const file of remoteFiles) {
      if (file === metadataFile) continue
      const preferred = uploadedCrate && this.remoteCratePath(file.key, uploadedCrate)
      const fallback = file.key.replace(/__/g, '/')
      const path = [preferred, fallback, file.key].find(candidate =>
        this.safeRelativePath(candidate) && candidate !== METADATA_FILE && !usedPaths.has(candidate))
      if (!path) throw new Error(`InvenioRDM file '${file.key}' has no safe import path.`)
      usedPaths.add(path)
      progress.report({ message: `Downloading ${path}...` })
      const content = await client.downloadFileContent(recordId, file.key, published)
      if (file.checksum && !this.sameContent(content, file)) {
        throw new Error(`The downloaded InvenioRDM file '${file.key}' failed its checksum check.`)
      }
      await this.ensureParentFolders(targetUri, path)
      await this.vscode.workspace.fs.writeFile(
        this.vscode.Uri.joinPath(targetUri, ...path.replace(/\\/g, '/').split('/')), content)
      mapping[path] = file.key
      this.addFileToCrate(crate, path, file.size)
    }

    const rockitUri = this.vscode.Uri.joinPath(targetUri, '.rockit')
    await this.vscode.workspace.fs.createDirectory(rockitUri)
    const mappingFile = `invenio-${recordId}-${this.randomId()}-mapping.json`
    await this.writeJson(this.vscode.Uri.joinPath(rockitUri, mappingFile), mapping)
    const landingPage = record.links?.self_html ||
      `${normalizeBaseUrl(repository.baseUrl)}/${published ? 'records' : 'uploads'}/${encodeURIComponent(recordId)}`
    const root = crate['@graph'].find(entity => entity?.['@id'] === './')
    await this.writeJson(this.vscode.Uri.joinPath(rockitUri, 'export-log.json'), [{
      pid: recordId, target: landingPage, repository: normalizeBaseUrl(repository.baseUrl),
      repositoryId: repository.id, mappingFile, crosswalkFile: input?.crosswalkId,
      syncType: 'update', remoteState: published ? 'published' : 'draft', status: 'cancelled',
      lastSuccessfulActionAt: this.now().toISOString(), datasetName: root?.title || root?.name,
    }])
    return {
      providerId: 'invenio', remoteId: recordId, state: published ? 'published' : 'draft',
      landingPage, mappingFile, downloadedFileCount: remoteFiles.length - (metadataFile ? 1 : 0),
      hasUploadedRoCrateMetadata: Boolean(uploadedCrate), importedWorkspaceUri: String(targetUri),
      crate, repositoryMetadata: this.legacyMetadata(record),
    }
  }

  addFileToCrate(crate, path, size) {
    const graph = crate['@graph']
    let root = graph.find(entity => entity?.['@id'] === './')
    if (!root) {
      root = { '@id': './', '@type': 'Dataset' }
      graph.push(root)
    }
    let entity = graph.find(candidate => candidate?.['@id'] === path)
    if (!entity) {
      entity = { '@id': path, '@type': 'File', name: path.split('/').pop() }
      graph.push(entity)
    }
    if (size != null && entity.contentSize === undefined) entity.contentSize = String(size)
    // The uploaded crate may already place this file under a nested Dataset.
    // Adding it to the root as well makes the Structure view show duplicate files.
    const referencedId = value => typeof value === 'string' ? value : value?.['@id']
    const linked = graph.some(parent => {
      const parts = Array.isArray(parent?.hasPart) ? parent.hasPart : [parent?.hasPart]
      return parts.some(part => referencedId(part) === entity['@id'])
    }) || (Array.isArray(entity['@reverse']?.hasPart)
      ? entity['@reverse'].hasPart : [entity['@reverse']?.hasPart])
      .some(parent => typeof referencedId(parent) === 'string')
    if (linked) return
    const parent = graph.filter(candidate => {
      const id = candidate?.['@id']
      const types = Array.isArray(candidate?.['@type']) ? candidate['@type'] : [candidate?.['@type']]
      return types.includes('Dataset') && typeof id === 'string' && id !== './' &&
        path.startsWith(id.endsWith('/') ? id : `${id}/`)
    }).sort((left, right) => right['@id'].length - left['@id'].length)[0] || root
    const parts = Array.isArray(parent.hasPart) ? parent.hasPart : parent.hasPart ? [parent.hasPart] : []
    parts.push({ '@id': entity['@id'] })
    parent.hasPart = parts
  }

  async uniqueImportDirectory(parentUri, recordId) {
    const name = `invenio-${recordId}`
    let candidate = name
    for (let suffix = 2; await this.exists(this.vscode.Uri.joinPath(parentUri, candidate)); suffix += 1) {
      candidate = `${name}-${suffix}`
    }
    const uri = this.vscode.Uri.joinPath(parentUri, candidate)
    await this.vscode.workspace.fs.createDirectory(uri)
    return uri
  }

  async exists(uri) {
    try { await this.vscode.workspace.fs.stat(uri); return true }
    catch { return false }
  }
}

module.exports = { InvenioImportOperation }
