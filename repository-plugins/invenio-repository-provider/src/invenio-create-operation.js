// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { InvenioUploadPackage, METADATA_FILE } = require('./invenio-upload-package')
const { prepareInvenioMetadata, prepareInvenioAccess } = require('./invenio-metadata')
const { normalizeBaseUrl } = require('./invenio-client')

class InvenioCreateOperation {
  constructor({ vscode, clientFactory, uploadPackage = new InvenioUploadPackage({ vscode }), now = () => new Date() }) {
    this.vscode = vscode
    this.clientFactory = clientFactory
    this.uploadPackage = uploadPackage
    this.now = now
  }

  async execute(input, progress = { report() {} }) {
    const repository = input?.repository
    if (!repository || typeof repository !== 'object') {
      throw new Error('The InvenioRDM repository configuration is missing.')
    }
    const rootUri = this.vscode.workspace.workspaceFolders?.[0]?.uri
    if (!rootUri) throw new Error('Open an RO-Crate workspace before exporting to InvenioRDM.')
    progress.report({ message: 'Reading RO-Crate metadata and files...' })
    const crate = await this.readCrate(rootUri)
    const metadata = prepareInvenioMetadata(input?.repositoryMetadata, input)
    const access = prepareInvenioAccess(input?.repositoryMetadata, input)
    const upload = await this.uploadPackage.prepare(rootUri, crate)
    const client = this.clientFactory(repository)

    progress.report({ message: 'Creating InvenioRDM draft record...' })
    const draft = await client.createDraft(metadata, access)
    const recordId = typeof draft?.id === 'string' || typeof draft?.id === 'number'
      ? String(draft.id) : undefined
    if (!recordId) throw new Error('InvenioRDM created a draft without returning its record ID.')

    const mapping = {}
    try {
      for (const file of upload.files) {
        progress.report({ message: `Uploading ${file.filename}...` })
        await client.startFileUpload(recordId, file.filename)
        await client.uploadFileContent(recordId, file.filename, file.content)
        await client.commitFileUpload(recordId, file.filename)
        mapping[file.localFileId || file.entityId] = file.filename
      }
    } catch (error) {
      throw new Error(`InvenioRDM draft ${recordId} was created, but file upload failed: ${error instanceof Error ? error.message : String(error)}`)
    }

    const baseUrl = normalizeBaseUrl(repository.baseUrl)
    const landingPage = typeof draft.links?.self_html === 'string'
      ? draft.links.self_html
      : `${baseUrl}/uploads/${encodeURIComponent(recordId)}`
    const mappingFile = `invenio-${recordId.replace(/[^a-zA-Z0-9._-]/g, '_')}-mapping.json`
    await this.persistExportState({
      rootUri, repository, crate, recordId, landingPage, mappingFile, mapping,
      crosswalkId: input?.crosswalkId,
    })
    progress.report({ message: 'InvenioRDM draft export complete.' })
    return {
      providerId: 'invenio', remoteId: recordId, state: 'draft',
      landingPage, mappingFile, uploadedFileCount: upload.files.length,
    }
  }

  async readCrate(rootUri) {
    let bytes
    try {
      bytes = await this.vscode.workspace.fs.readFile(this.vscode.Uri.joinPath(rootUri, METADATA_FILE))
    } catch (error) {
      throw new Error(`The workspace does not contain ${METADATA_FILE}: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      const crate = JSON.parse(new TextDecoder().decode(bytes))
      if (!Array.isArray(crate?.['@graph'])) throw new Error('Missing @graph array')
      return crate
    } catch (error) {
      throw new Error(`Could not parse ${METADATA_FILE}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async persistExportState({ rootUri, repository, crate, recordId, landingPage, mappingFile, mapping, crosswalkId }) {
    const rockitUri = this.vscode.Uri.joinPath(rootUri, '.rockit')
    await this.vscode.workspace.fs.createDirectory(rockitUri)
    await this.writeJson(this.vscode.Uri.joinPath(rockitUri, mappingFile), mapping)
    const logUri = this.vscode.Uri.joinPath(rockitUri, 'export-log.json')
    let entries = []
    try {
      const parsed = JSON.parse(new TextDecoder().decode(await this.vscode.workspace.fs.readFile(logUri)))
      if (Array.isArray(parsed)) entries = parsed
    } catch { /* No export log exists yet. */ }
    const root = crate['@graph'].find(entity => entity?.['@id'] === './')
    entries.push({
      pid: recordId,
      target: landingPage,
      repository: normalizeBaseUrl(repository.baseUrl),
      repositoryId: repository.id,
      mappingFile,
      crosswalkFile: crosswalkId,
      syncType: 'create',
      remoteState: 'draft',
      status: 'success',
      lastSuccessfulActionAt: this.now().toISOString(),
      datasetName: root?.title || root?.name,
    })
    await this.writeJson(logUri, entries)
  }

  writeJson(uri, value) {
    return this.vscode.workspace.fs.writeFile(
      uri, new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`),
    )
  }
}

module.exports = { InvenioCreateOperation }
