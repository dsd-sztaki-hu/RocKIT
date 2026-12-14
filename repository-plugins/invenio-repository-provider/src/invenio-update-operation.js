// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { createHash } = require('node:crypto')
const { InvenioCreateOperation } = require('./invenio-create-operation')
const { prepareInvenioMetadata } = require('./invenio-metadata')
const { normalizeBaseUrl } = require('./invenio-client')

class InvenioUpdateOperation extends InvenioCreateOperation {
  async execute(input, progress = { report() {} }) {
    const repository = input?.repository
    const target = input?.exportTarget
    if (!repository || typeof repository !== 'object') {
      throw new Error('The InvenioRDM repository configuration is missing.')
    }
    const recordId = typeof target?.pid === 'string' ? target.pid.trim() : ''
    if (!recordId || !this.safeMappingFile(target?.mappingFile)) {
      throw new Error('Select an existing InvenioRDM draft before updating it.')
    }
    if (target.repositoryId && target.repositoryId !== repository.id) {
      throw new Error('The selected InvenioRDM draft belongs to another repository connection.')
    }
    const rootUri = this.vscode.workspace.workspaceFolders?.[0]?.uri
    if (!rootUri) throw new Error('Open an RO-Crate workspace before updating InvenioRDM.')
    progress.report({ message: 'Reading RO-Crate metadata and files...' })
    const crate = await this.readCrate(rootUri)
    const upload = await this.uploadPackage.prepare(rootUri, crate)
    const client = this.clientFactory(repository)

    progress.report({ message: `Loading InvenioRDM draft ${recordId}...` })
    if (await client.hasPublishedRecord(recordId)) {
      throw new Error('Published InvenioRDM records cannot be updated from RocKIT.')
    }
    const draft = await client.getDraft(recordId)
    if (draft?.is_published !== false || !draft.metadata || !draft.access || !draft.files) {
      throw new Error('The selected InvenioRDM record is not a writable unpublished draft.')
    }
    const metadata = input?.repositoryMetadata
      ? { ...draft.metadata, ...prepareInvenioMetadata(input.repositoryMetadata) }
      : this.updateFromCrate(draft.metadata, crate)
    const remoteFiles = this.normalizeRemoteFiles(await client.listDraftFiles(recordId))
    const plan = this.reconciliationPlan(upload.files, remoteFiles)
    const mapping = Object.fromEntries(upload.files.map(file =>
      [file.localFileId || file.entityId, file.filename]))

    try {
      for (const file of [...plan.removed, ...plan.replaced.map(pair => pair.remote)]) {
        progress.report({ message: `Removing ${file.key}...` })
        await client.deleteDraftFile(recordId, file.key)
      }
      for (const file of [...plan.replaced.map(pair => pair.local), ...plan.added]) {
        progress.report({ message: `Uploading ${file.filename}...` })
        await client.startFileUpload(recordId, file.filename)
        await client.uploadFileContent(recordId, file.filename, file.content)
        await client.commitFileUpload(recordId, file.filename)
      }
      progress.report({ message: 'Updating InvenioRDM draft metadata...' })
      await client.updateDraft(recordId, {
        metadata,
        access: draft.access,
        files: draft.files,
        ...(draft.custom_fields ? { custom_fields: draft.custom_fields } : {}),
        ...(draft.pids ? { pids: draft.pids } : {}),
      })
    } catch (error) {
      throw new Error(`InvenioRDM draft ${recordId} was not fully updated: ${error instanceof Error ? error.message : String(error)}`)
    }

    const landingPage = draft.links?.self_html || target.target ||
      `${normalizeBaseUrl(repository.baseUrl)}/uploads/${encodeURIComponent(recordId)}`
    await this.persistUpdateState({
      rootUri, repository, crate, recordId, landingPage,
      mappingFile: target.mappingFile, mapping,
      crosswalkId: input?.crosswalkId || target.crosswalkFile,
    })
    progress.report({ message: 'InvenioRDM draft update complete.' })
    return {
      providerId: 'invenio', remoteId: recordId, state: 'draft', landingPage,
      mappingFile: target.mappingFile,
      addedFileCount: plan.added.length,
      replacedFileCount: plan.replaced.length,
      removedFileCount: plan.removed.length,
      unchangedFileCount: plan.unchanged.length,
    }
  }

  safeMappingFile(value) {
    return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.json$/.test(value) &&
      !value.includes('..')
  }

  normalizeRemoteFiles(payload) {
    if (!payload || !Array.isArray(payload.entries)) {
      throw new Error('InvenioRDM returned an invalid draft file list.')
    }
    return payload.entries.map(entry => {
      if (typeof entry?.key !== 'string' || !entry.key) {
        throw new Error('InvenioRDM returned a draft file without a key.')
      }
      return entry
    })
  }

  reconciliationPlan(localFiles, remoteFiles) {
    const remoteByName = new Map(remoteFiles.map(file => [file.key, file]))
    const localNames = new Set(localFiles.map(file => file.filename))
    const added = []
    const replaced = []
    const unchanged = []
    for (const local of localFiles) {
      const remote = remoteByName.get(local.filename)
      if (!remote) added.push(local)
      else if (this.sameContent(local.content, remote)) unchanged.push({ local, remote })
      else replaced.push({ local, remote })
    }
    return { added, replaced, unchanged, removed: remoteFiles.filter(file => !localNames.has(file.key)) }
  }

  sameContent(content, remote) {
    if (typeof remote.checksum !== 'string' || !/^md5:[a-f0-9]{32}$/i.test(remote.checksum)) {
      return false
    }
    const bytes = Buffer.from(content.buffer, content.byteOffset, content.byteLength)
    return (remote.size == null || remote.size === bytes.length) &&
      createHash('md5').update(bytes).digest('hex') === remote.checksum.slice(4).toLowerCase()
  }

  updateFromCrate(existing, crate) {
    const root = crate['@graph'].find(entity => entity?.['@id'] === './') || {}
    const metadata = { ...existing }
    for (const [source, target] of [
      ['name', 'title'], ['title', 'title'], ['datePublished', 'publication_date'],
      ['description', 'description'],
    ]) {
      if (typeof root[source] === 'string' && root[source].trim()) {
        metadata[target] = root[source].trim()
      }
    }
    return metadata
  }

  async persistUpdateState({ rootUri, repository, crate, recordId, landingPage, mappingFile, mapping, crosswalkId }) {
    const rockitUri = this.vscode.Uri.joinPath(rootUri, '.rockit')
    await this.vscode.workspace.fs.createDirectory(rockitUri)
    const logUri = this.vscode.Uri.joinPath(rockitUri, 'export-log.json')
    let entries = []
    try {
      const parsed = JSON.parse(new TextDecoder().decode(await this.vscode.workspace.fs.readFile(logUri)))
      if (Array.isArray(parsed)) entries = parsed
    } catch { /* No export log exists yet. */ }
    await this.writeJson(this.vscode.Uri.joinPath(rockitUri, mappingFile), mapping)
    const root = crate['@graph'].find(entity => entity?.['@id'] === './')
    entries.push({
      pid: recordId, target: landingPage, repository: normalizeBaseUrl(repository.baseUrl),
      repositoryId: repository.id, mappingFile, crosswalkFile: crosswalkId,
      syncType: 'update', remoteState: 'draft', status: 'success',
      lastSuccessfulActionAt: this.now().toISOString(), datasetName: root?.title || root?.name,
    })
    await this.writeJson(logUri, entries)
  }
}

module.exports = { InvenioUpdateOperation }
