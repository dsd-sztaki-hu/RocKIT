// Copyright (C) 2026 SZTAKI. SPDX-License-Identifier: Apache-2.0

const path = require('node:path')
const { normalizeApiBaseUrl } = require('./rohub-client')
const { RohubLinkOperation } = require('./rohub-link-operation')

// Deliberately static until the metadata/crosswalk workflow is implemented.
const DUMMY_METADATA = {
  title: 'RocKIT test export',
  description: 'Test Research Object exported from RocKIT.',
  research_areas: ['Biology'],
  access_mode: 'PRIVATE',
  type: 'Basic Research Object',
  creation_mode: 'MANUAL',
}
const METADATA_FILE = 'ro-crate-metadata.json'

class RohubCreateOperation extends RohubLinkOperation {
  async execute(input, progress = { report() {} }) {
    const repository = this.object(input?.repository)
    if (!repository?.id || !repository?.baseUrl) {
      throw new Error('The ROHub repository configuration is missing.')
    }
    const rootUri = this.workspaceRoot()
    if (rootUri.scheme !== 'file') throw new Error('ROHub export requires a local workspace.')
    const metadataUri = this.vscode.Uri.joinPath(rootUri, METADATA_FILE)
    const crate = this.parseCrate(await this.readFile(metadataUri, `Could not read ${METADATA_FILE}.`))
    progress.report({ message: 'Checking files for ROHub export...' })
    const files = await this.collectFiles(rootUri, crate)
    // Validate the existing log before making any remote changes.
    await this.readExportLog(this.vscode.Uri.joinPath(rootUri, '.rockit', 'export-log.json'))
    const mappingFileName = await this.createUniqueMappingFile(rootUri)
    const mappingUri = this.vscode.Uri.joinPath(rootUri, '.rockit', mappingFileName)
    const client = this.clientFactory(repository)
    const token = () => this.authentication.accessToken(input)
    progress.report({ message: 'Creating test Research Object in ROHub...' })
    const researchObject = await client.createResearchObject({ ...DUMMY_METADATA }, await token())
    const identifier = this.requireIdentifier(researchObject, 'Research Object')
    const target = this.text(researchObject.shared_link) ||
      this.text(researchObject.api_link) ||
      `${normalizeApiBaseUrl(repository.baseUrl)}ros/${encodeURIComponent(identifier)}/`
    const mapping = { './': identifier }
    const entry = {
      pid: identifier,
      target,
      repository: this.normalizeBaseUrl(repository.baseUrl),
      repositoryId: repository.id,
      mappingFile: mappingFileName,
      syncType: 'create',
      remoteState: this.text(researchObject.status)?.toLowerCase() || 'live',
      datasetName: DUMMY_METADATA.title,
    }
    const persist = async (status, errorMessage) => {
      await this.writeJson(mappingUri, mapping)
      await this.writeLinkLog(rootUri, {
        ...entry, status,
        ...(errorMessage ? { errorMessage } : {}),
        ...(status === 'success' ? { lastSuccessfulActionAt: this.now().toISOString() } : {}),
      })
    }
    const folders = new Map()
    const ensureFolder = async directory => {
      if (!directory) return undefined
      if (folders.has(directory)) return folders.get(directory)
      const parent = path.posix.dirname(directory)
      const parentId = await ensureFolder(parent === '.' ? '' : parent)
      const folder = await client.createFolder(identifier, path.posix.basename(directory), parentId, await token())
      const folderId = this.requireIdentifier(folder, `folder ${directory}`)
      folders.set(directory, folderId)
      for (const entity of this.graph(crate)) {
        if (this.hasType(entity, 'Dataset') && this.relativePath(entity['@id']) === directory) {
          mapping[entity['@id']] = folderId
        }
      }
      await persist('cancelled')
      return folderId
    }
    try {
      await persist('cancelled')
      // Include explicit empty Dataset directories as well as file parent directories.
      for (const entity of this.graph(crate)) {
        if (entity['@id'] !== './' && this.hasType(entity, 'Dataset')) {
          const directory = this.relativePath(entity['@id'])
          if (directory) await ensureFolder(directory)
        }
      }
      for (const [index, file] of files.entries()) {
        progress.report({ message: `Uploading ${index + 1}/${files.length}: ${file.entryPath}...`,
          completedSteps: index, totalSteps: files.length })
        const parent = path.posix.dirname(file.entryPath)
        const folderId = await ensureFolder(parent === '.' ? '' : parent)
        const resource = await client.uploadResource(identifier, {
          filePath: file.uri.fsPath, filename: path.posix.basename(file.entryPath), folderId,
        }, await token())
        const resourceId = this.requireIdentifier(resource, `uploaded file ${file.entryPath}`)
        for (const entityId of file.entityIds) mapping[entityId] = resourceId
        await persist('cancelled')
      }
      await persist('success')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await persist('failed', message)
      throw new Error(`ROHub export stopped for ${target}: ${message}. Completed mappings are in .rockit/${mappingFileName}.`, { cause: error })
    }
    progress.report({ message: 'ROHub export complete.', completedSteps: files.length, totalSteps: files.length })
    return { providerId: 'rohub', remoteId: identifier, landingPage: target,
      mappingFileName, uploadedFileCount: files.length }
  }

  requireIdentifier(value, label) {
    const id = this.text(value?.identifier)
    if (!id) throw new Error(`ROHub did not return an identifier for ${label}.`)
    return id
  }

  hasType(entity, type) {
    const types = Array.isArray(entity['@type']) ? entity['@type'] : [entity['@type']]
    return types.some(value => typeof value === 'string' && value.split(/[/#:]/).pop() === type)
  }

  relativePath(value) {
    if (typeof value !== 'string') return undefined
    let normalized = value.replace(/\\/g, '/')
    if (normalized.startsWith('file://./')) normalized = normalized.slice(9)
    if (normalized.startsWith('./')) normalized = normalized.slice(2)
    normalized = normalized.replace(/\/$/, '')
    if (!normalized || normalized.startsWith('/') || normalized.startsWith('#') ||
        /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(normalized)) return undefined
    if (normalized.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error(`Invalid ROHub export path: ${value}`)
    }
    return normalized
  }

  async collectFiles(rootUri, crate) {
    const files = new Map()
    for (const entity of this.graph(crate)) {
      if (!this.hasType(entity, 'File')) continue
      const id = this.text(entity['@id'])
      if (!id) throw new Error('A File entity has no identifier.')
      const entryPath = this.relativePath(id) || this.relativePath(entity.contentUrl) ||
        (this.text(entity.name) && this.relativePath(
          `${this.text(entity.directoryLabel) ? `${entity.directoryLabel}/` : ''}${entity.name}`))
      if (!entryPath) throw new Error(`Could not resolve the local file for ${id}.`)
      const uri = this.vscode.Uri.joinPath(rootUri, ...entryPath.split('/'))
      const stat = await this.vscode.workspace.fs.stat(uri)
      if (stat.type & this.vscode.FileType.Directory) throw new Error(`Expected a file: ${entryPath}`)
      const existing = files.get(entryPath)
      if (existing) existing.entityIds.push(id)
      else files.set(entryPath, { entryPath, uri, entityIds: [id] })
    }
    // Keep the original crate available as a resource while native metadata is static.
    if (!files.has(METADATA_FILE)) files.set(METADATA_FILE, {
      entryPath: METADATA_FILE,
      uri: this.vscode.Uri.joinPath(rootUri, METADATA_FILE),
      entityIds: [METADATA_FILE],
    })
    return Array.from(files.values())
  }

  async readExportLog(uri) {
    if (!(await this.exists(uri))) return []
    const parsed = JSON.parse(new TextDecoder().decode(await this.vscode.workspace.fs.readFile(uri)))
    if (!Array.isArray(parsed)) throw new Error('The ROHub export log must be a JSON array.')
    return parsed
  }
}

module.exports = { RohubCreateOperation, DUMMY_METADATA }
