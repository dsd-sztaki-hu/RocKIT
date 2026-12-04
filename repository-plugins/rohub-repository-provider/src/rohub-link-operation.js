// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { rohubPortalUrl } = require('./rohub-client')
const { randomBytes } = require('node:crypto')

const {
  appendExportLogEvent,
  normalizeExportLogEntries,
  serializeExportLogEntries,
} = require('./export-log')

const METADATA_FILE = 'ro-crate-metadata.json'
const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
const UUID = new RegExp(`^${UUID_PATTERN}$`, 'i')
const UUID_IN_PATH = new RegExp(`(?:^|/)(${UUID_PATTERN})(?:/|$)`, 'i')

class RohubLinkOperation {
  constructor({ vscode, clientFactory, authentication, now = () => new Date(), randomId }) {
    this.vscode = vscode
    this.clientFactory = clientFactory
    this.authentication = authentication
    this.now = now
    this.randomId = randomId || (() => randomBytes(8).toString('hex'))
  }

  async execute(input, progress = { report() {} }) {
    const repository = this.object(input?.repository)
    if (!repository?.baseUrl) {
      throw new Error('The ROHub repository configuration is missing.')
    }
    const value = this.text(input?.datasetUrl)
    if (!value) throw new Error('Enter an ROHub Research Object identifier or URL.')
    const identifier = this.extractIdentifier(value)
    if (!identifier) {
      throw new Error('Could not extract an ROHub Research Object UUID from the supplied value.')
    }
    if (input?.mode !== 'preview' && input?.mode !== 'link') {
      throw new Error("The ROHub link mode must be either 'preview' or 'link'.")
    }

    const rootUri = this.workspaceRoot()
    const localCrate = this.parseCrate(await this.readFile(
      this.vscode.Uri.joinPath(rootUri, METADATA_FILE),
      `The workspace does not contain ${METADATA_FILE}.`,
    ))
    progress.report({ messageKey: 'loadingRohubObject', message: 'Loading ROHub Research Object {0}...', messageArgs: [identifier] })
    const accessToken = await this.authentication.accessToken(input)
    const client = this.clientFactory(repository)
    const researchObject = this.object(await client.getResearchObject(identifier, accessToken))
    if (!researchObject) throw new Error('ROHub returned an invalid Research Object response.')

    const localDatasetTitle = this.rootDatasetName(localCrate)
    const remoteDatasetTitle = this.text(researchObject.title)
    if (input.mode === 'preview') {
      return {
        providerId: 'rohub',
        remoteId: identifier,
        localDatasetTitle,
        remoteDatasetTitle,
        titleMismatch: this.normalizeTitle(localDatasetTitle) !==
          this.normalizeTitle(remoteDatasetTitle),
      }
    }

    progress.report({ messageKey: 'downloadingRohubMetadata', message: 'Downloading ROHub RO-Crate metadata...' })
    const remoteCrate = this.parseCrate(
      await client.downloadCrateMetadata(identifier, accessToken),
      'ROHub returned invalid RO-Crate metadata.',
    )
    const mapping = this.buildEntityIdMapping(localCrate, remoteCrate)
    const repositoryUrl = this.normalizeBaseUrl(repository.baseUrl)
    const mappingFileName =
      (await this.findExistingMappingFile(rootUri, repository, identifier)) ||
      (await this.createUniqueMappingFile(rootUri))
    await this.writeJson(
      this.vscode.Uri.joinPath(rootUri, '.rockit', mappingFileName),
      mapping,
    )
    const target = this.text(researchObject.shared_link) ||
      this.text(researchObject.api_link) ||
      `https://www.rohub.org/${identifier}?activetab=overview`
    await this.writeLinkLog(rootUri, {
      pid: identifier,
      target,
      repository: repositoryUrl,
      repositoryId: repository.id,
      mappingFile: mappingFileName,
      crosswalkFile: repository.crosswalkId,
      syncType: 'update',
      remoteState: this.text(researchObject.status)?.toLowerCase(),
      status: 'success',
      lastSuccessfulActionAt: this.now().toISOString(),
      datasetName: localDatasetTitle || remoteDatasetTitle,
    })

    const unmappedEntityIds = Object.entries(mapping)
      .filter(([, remoteId]) => !remoteId)
      .map(([localId]) => localId)
    return {
      providerId: 'rohub',
      remoteId: identifier,
      target,
      repository: repositoryUrl,
      repositoryId: repository.id,
      mappingFileName,
      mappedEntityCount: Object.keys(mapping).length - unmappedEntityIds.length,
      unmappedEntityIds,
      datasetName: localDatasetTitle || remoteDatasetTitle,
    }
  }

  async listTargets(input) {
    const repository = this.object(input?.repository)
    if (!repository?.baseUrl) {
      throw new Error('The ROHub repository configuration is missing.')
    }
    const rootUri = this.workspaceRoot()
    const entries = normalizeExportLogEntries(await this.readExportLog(
      this.vscode.Uri.joinPath(rootUri, '.rockit', 'export-log.json'),
    ))
    const repositoryUrl = this.normalizeBaseUrl(repository.baseUrl).toLowerCase()
    const latestByMappingFile = new Map()
    for (const entry of entries) {
      if (entry.repositoryId ? entry.repositoryId !== repository.id :
          this.normalizeBaseUrl(entry.repository).toLowerCase() !== repositoryUrl) continue
      const importJobId = this.text(entry.importJobId)
      const pid = this.text(entry.pid) || (!importJobId ? this.extractIdentifier(entry.target) : '')
      const recordId = this.text(entry.recordId)
      const recordKey = recordId || this.text(entry.mappingFile)
      if ((!pid && !importJobId) || !recordKey) continue
      latestByMappingFile.set(recordKey, {
        pid: pid || '',
        recordId,
        importJobId,
        target: importJobId && !pid ? rohubPortalUrl(repository.baseUrl) : entry.target,
        repository: entry.repository,
        repositoryId: entry.repositoryId,
        mappingFile: entry.mappingFile || '',
        crosswalkFile: entry.crosswalkFile,
        lastSuccessfulActionAt: entry.lastSuccessfulActionAt,
        syncType: entry.syncType,
        status: entry.status,
        errorMessage: entry.errorMessage,
        datasetName: entry.datasetName,
      })
    }
    return Array.from(latestByMappingFile.values()).sort((left, right) =>
      (right.lastSuccessfulActionAt || '').localeCompare(
        left.lastSuccessfulActionAt || '',
      ))
  }

  extractIdentifier(value) {
    const direct = value.replace(/^rohub:/i, '').trim()
    if (UUID.test(direct)) return direct.toLowerCase()
    try {
      const url = new URL(value)
      const queryIdentifier = url.searchParams.get('ro')?.trim()
      if (queryIdentifier && UUID.test(queryIdentifier)) {
        return queryIdentifier.toLowerCase()
      }
      return decodeURIComponent(url.pathname).match(UUID_IN_PATH)?.[1]?.toLowerCase()
    } catch {
      return undefined
    }
  }

  buildEntityIdMapping(localCrate, remoteCrate) {
    const remoteFiles = this.graph(remoteCrate).filter(entity => this.isFile(entity))
    const remoteIds = new Set(remoteFiles.map(entity => this.text(entity['@id'])).filter(Boolean))
    const remoteByName = new Map()
    for (const entity of remoteFiles) {
      const id = this.text(entity['@id'])
      if (!id) continue
      for (const key of this.entityMatchKeys(entity)) {
        const matches = remoteByName.get(key) || []
        matches.push(id)
        remoteByName.set(key, matches)
      }
    }

    const mapping = {}
    for (const entity of this.graph(localCrate).filter(candidate => this.isFile(candidate))) {
      const localId = this.text(entity['@id'])
      if (!localId) continue
      let remoteId = remoteIds.has(localId) ? localId : undefined
      if (!remoteId) {
        const candidates = new Set(this.entityMatchKeys(entity)
          .flatMap(key => remoteByName.get(key) || []))
        if (candidates.size === 1) remoteId = Array.from(candidates)[0]
      }
      mapping[localId] = remoteId || ''
    }
    return Object.fromEntries(
      Object.entries(mapping).sort(([left], [right]) => left.localeCompare(right)),
    )
  }

  entityMatchKeys(entity) {
    const values = []
    const name = this.text(entity.name)
    if (name) values.push(name)
    const id = this.text(entity['@id'])
    if (id && !id.startsWith('#')) {
      const path = id.replace(/\\/g, '/').replace(/[?#].*$/, '')
      const tail = path.split('/').filter(Boolean).at(-1)
      if (tail) {
        try { values.push(decodeURIComponent(tail)) } catch { values.push(tail) }
      }
    }
    return Array.from(new Set(values.map(value =>
      value.trim().replace(/\s+/g, ' ').toLowerCase()).filter(Boolean)))
  }

  graph(crate) {
    return Array.isArray(crate?.['@graph'])
      ? crate['@graph'].filter(entity => this.object(entity))
      : []
  }

  isFile(entity) {
    const type = entity['@type']
    return (Array.isArray(type) ? type : [type]).includes('File')
  }

  rootDatasetName(crate) {
    const root = this.graph(crate).find(entity => entity['@id'] === './')
    const value = root?.title ?? root?.name
    if (Array.isArray(value)) return value.map(item => this.text(item)).find(Boolean)
    return this.text(value)
  }

  workspaceRoot() {
    const root = this.vscode.workspace.workspaceFolders?.[0]?.uri
    if (!root) throw new Error('Open an RO-Crate workspace before linking it to ROHub.')
    return root
  }

  async readFile(uri, missingMessage) {
    try {
      return await this.vscode.workspace.fs.readFile(uri)
    } catch (error) {
      throw new Error(missingMessage, { cause: error })
    }
  }

  parseCrate(value, message = `Failed to parse ${METADATA_FILE}.`) {
    if (this.object(value) && Array.isArray(value['@graph'])) return value
    try {
      const parsed = JSON.parse(new TextDecoder().decode(value))
      if (this.object(parsed) && Array.isArray(parsed['@graph'])) return parsed
    } catch { /* Report the common error below. */ }
    throw new Error(message)
  }

  async findExistingMappingFile(rootUri, repository, identifier) {
    const entries = normalizeExportLogEntries(await this.readExportLog(
      this.vscode.Uri.joinPath(rootUri, '.rockit', 'export-log.json'),
    ))
    return entries
      .filter(entry => this.text(entry.pid) === identifier &&
        (entry.repositoryId ? entry.repositoryId === repository.id :
          this.normalizeBaseUrl(entry.repository).toLowerCase() === this.normalizeBaseUrl(repository.baseUrl).toLowerCase()))
      .sort((left, right) => (right.lastSuccessfulActionAt || '')
        .localeCompare(left.lastSuccessfulActionAt || ''))[0]?.mappingFile
  }

  async createUniqueMappingFile(rootUri) {
    const rockitUri = this.vscode.Uri.joinPath(rootUri, '.rockit')
    await this.vscode.workspace.fs.createDirectory(rockitUri)
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const filename = `${this.randomId()}.json`
      if (!(await this.exists(this.vscode.Uri.joinPath(rockitUri, filename)))) return filename
    }
    return `${Date.now()}-${this.randomId()}.json`
  }

  async writeLinkLog(rootUri, entry) {
    const uri = this.vscode.Uri.joinPath(rootUri, '.rockit', 'export-log.json')
    const entries = normalizeExportLogEntries(await this.readExportLog(uri))
    await this.writeJson(uri, serializeExportLogEntries(appendExportLogEvent(entries, entry)))
  }

  async readExportLog(uri) {
    try {
      return JSON.parse(new TextDecoder().decode(await this.vscode.workspace.fs.readFile(uri)))
    } catch {
      return []
    }
  }

  async writeJson(uri, value) {
    await this.vscode.workspace.fs.writeFile(
      uri,
      new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`),
    )
  }

  async exists(uri) {
    try {
      await this.vscode.workspace.fs.stat(uri)
      return true
    } catch {
      return false
    }
  }

  normalizeBaseUrl(value) {
    const url = new URL(value)
    url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/api$/, '') || '/'
    url.search = ''
    url.hash = ''
    return url.toString().replace(/\/+$/, '')
  }

  normalizeTitle(value) {
    return (value || '').trim().replace(/\s+/g, ' ').toLowerCase()
  }

  text(value) {
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
    return undefined
  }

  object(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  }
}

module.exports = { RohubLinkOperation }
