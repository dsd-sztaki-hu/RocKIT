// Copyright (C) 2026 SZTAKI. SPDX-License-Identifier: Apache-2.0

const path = require('node:path')
const { normalizeApiBaseUrl, rohubPortalUrl } = require('./rohub-client')
const { RohubLinkOperation } = require('./rohub-link-operation')
const { createRohubZip } = require('./rohub-zip-package')
const { captureFileState } = require('./rohub-file-state')
const { readCrateMetadata, keywordsFromApi, sameSet } = require('./rohub-metadata')
const { prepareRohubExport, verifyRohubExport } = require('./rohub-export-options')

const METADATA_FILE = 'ro-crate-metadata.json'

class RohubCreateOperation extends RohubLinkOperation {
  constructor(options) {
    super(options)
    this.createZip = options.createZip || createRohubZip
    this.sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)))
    this.pollIntervalMs = options.pollIntervalMs ?? 2000
    this.maxJobPolls = options.maxJobPolls ?? 900
    this.lookupTimeoutMs = options.lookupTimeoutMs ?? 10000
    this.lookupAttempts = options.lookupAttempts ?? 12
    this.lookupDelayMs = options.lookupDelayMs ?? 1500
    this.discoveryTimeoutMs = options.discoveryTimeoutMs ?? 45000
  }

  async execute(input, progress = { report() {} }) {
    const repository = this.object(input?.repository)
    if (!repository?.id || !repository?.baseUrl) throw new Error('The ROHub repository configuration is missing.')
    const rootUri = this.workspaceRoot()
    if (rootUri.scheme !== 'file') throw new Error('ROHub export requires a local workspace.')
    const metadataUri = this.vscode.Uri.joinPath(rootUri, METADATA_FILE)
    const crate = this.parseCrate(await this.readFile(metadataUri, `Could not read ${METADATA_FILE}.`))
    progress.report({ message: 'Preparing RO-Crate ZIP for ROHub...' })
    const files = await this.collectFiles(rootUri, crate)
    const preview = this.vscode.Uri.joinPath(rootUri, 'ro-crate-preview.html')
    if (!files.some(file => file.entryPath === 'ro-crate-preview.html') && await this.exists(preview)) {
      files.push({ entryPath: 'ro-crate-preview.html', uri: preview, entityIds: ['ro-crate-preview.html'] })
    }
    const uploadCrate = JSON.parse(JSON.stringify(crate))
    const rewrittenIds = new Map(files.flatMap(file => file.entityIds.map(id => [id, file.entryPath])))
    this.rewritePackagedIds(uploadCrate, rewrittenIds)
    const directories = this.graph(crate).filter(entity => this.hasType(entity, 'Dataset'))
      .map(entity => this.relativePath(entity['@id'])).filter(Boolean)
    await this.readExportLog(this.vscode.Uri.joinPath(rootUri, '.rockit', 'export-log.json'))
    const client = this.clientFactory(repository)
    const token = () => this.authentication.accessToken(input)
    const metadata = await readCrateMetadata(crate)
    const details = await prepareRohubExport({ vscode: this.vscode, client, token, metadata })
    if (!details) return { cancelled: true }
    // Keep the source title during import. ROHub can retain it until native
    // setup, regardless of the title requested in the export form.
    // Include the reviewed description, then set/verify native fields after import.
    const rootId = this.graph(crate).find(v => v['@id']?.replace(/^\.\//, '') === METADATA_FILE)?.about?.['@id'] || './'
    const packagedRoot = this.graph(uploadCrate).find(v => v['@id'] === rootId)
    packagedRoot.description = details.description
    packagedRoot['https://schema.org/description'] = details.description
    if (Object.hasOwn(packagedRoot, 'http://schema.org/description')) packagedRoot['http://schema.org/description'] = details.description
    let archive
    let entry
    const persist = async (status, errorMessage) => {
      await this.vscode.workspace.fs.createDirectory(this.vscode.Uri.joinPath(rootUri, '.rockit'))
      await this.writeLinkLog(rootUri, { ...entry, status,
        ...(errorMessage ? { errorMessage } : {}),
        ...(status === 'success' ? { lastSuccessfulActionAt: this.now().toISOString() } : {}),
      })
    }
    try {
      const fileState = await captureFileState(files)
      archive = await this.createZip({ files, directories, metadata: uploadCrate, metadataPath: metadataUri.fsPath })
      progress.report({ message: 'Checking existing ROHub Research Objects...' })
      const before = await this.captureResearchObjects(client, token)
      const uploadStartedAt = this.now().getTime()
      progress.report({ message: 'Uploading RO-Crate ZIP to ROHub...', completedSteps: 1, totalSteps: 3 })
      const upload = await client.uploadCrate(archive.zipPath, await token())
      const jobId = this.requireIdentifier(upload, 'ZIP import job')
      entry = {
        importJobId: jobId,
        target: rohubPortalUrl(repository.baseUrl),
        importJobUrl: `${normalizeApiBaseUrl(repository.baseUrl)}jobs/${encodeURIComponent(jobId)}/`,
        repository: this.normalizeBaseUrl(repository.baseUrl), repositoryId: repository.id,
        recordId: `rohub-import:${jobId}`, syncType: 'create', remoteState: 'importing',
        datasetName: details.title,
      }
      await persist('cancelled')
      const job = await this.waitForImport(client, jobId, token, progress)
      entry.remoteState = 'imported'
      if (job.warnings) entry.importWarnings = job.warnings
      // Native setup needs the actual RO ID, never the import job ID.
      progress.report({ message: 'Looking for the imported Research Object...', completedSteps: 2, totalSteps: 3 })
      const discovery = {}
      const researchObject = await this.findImportedResearchObject(client, token, before,
        [metadata.title, ...(metadata.titles || []), this.rootDatasetName(crate), details.title],
        uploadStartedAt, this.now().getTime(), discovery)
      if (researchObject) {
        entry.pid = researchObject.identifier
        entry.target = researchObject.shared_link
        entry.datasetName = researchObject.title || entry.datasetName
      }
      if (!entry.pid) {
        entry.remoteState = 'configuration-pending'
        throw new Error(`The ZIP import completed, but the Research Object could not be identified for its required metadata setup. ${discovery.reason || ''} The import job is recorded; check ROHub before exporting again`)
      }
      entry.remoteState = 'configuring'
      await persist('cancelled')
      progress.report({ message: 'Setting ROHub description, research areas and permissions...' })
      await client.updateResearchObject(entry.pid, details, await token())
      verifyRohubExport(await client.getResearchObject(entry.pid, await token()), details)
      const keywords = [...new Set(metadata.keywords || [])]
      if (keywords.length) {
        progress.report({ message: 'Setting ROHub keywords from the local crate...' })
        await client.setKeywords(entry.pid, keywords, await token())
        if (!sameSet(keywordsFromApi(await client.getKeywords(entry.pid, await token())), keywords)) {
          throw new Error('The ZIP was imported, but ROHub did not retain the local keywords. Check the existing RO before exporting again.')
        }
      }
      entry.remoteState = 'configured'
      entry.datasetName = details.title
      entry.rohubFileState = fileState
      await persist('success')
      progress.report({ message: 'ROHub ZIP import complete.', completedSteps: 3, totalSteps: 3 })
      return { providerId: 'rohub', importJobId: jobId, jobUrl: entry.importJobUrl,
        remoteId: entry.pid, landingPage: entry.target,
        uploadedFileCount: files.length, warnings: job.warnings }
    } catch (error) {
      if (entry) {
        const message = error instanceof Error ? error.message : String(error)
        await persist('failed', message)
        throw new Error(`ROHub ZIP import stopped (${entry.target}): ${message}. Import state is saved in .rockit/export-log.json.`, { cause: error })
      }
      throw error
    } finally {
      if (archive) await archive.cleanup()
    }
  }

  async captureResearchObjects(client, token) {
    let lastError
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const user = await client.whoAmI(await token(), this.lookupTimeoutMs)
        const owner = this.text(user.username) || this.text(user.email)
        if (!owner) throw new Error('The signed-in ROHub account has no username or email.')
        const records = await client.listResearchObjects(owner, await token(), { timeoutMs: this.lookupTimeoutMs })
        return { owner, ids: new Set(records.map(record => this.text(record.identifier)?.toLowerCase()).filter(Boolean)),
          identities: new Set([owner, user.email, user.id, user.identifier].map(value => this.text(value)?.toLowerCase()).filter(Boolean)) }
      } catch (error) {
        lastError = error
        if (attempt < 2) await this.sleep(this.lookupDelayMs)
      }
    }
    // Without a baseline we cannot distinguish this import from older ROs.
    // Fail before uploading instead of creating an RO we cannot identify.
    throw new Error(`Could not read the existing ROHub Research Objects. Export has not started: ${lastError.message}`, { cause: lastError })
  }

  async findImportedResearchObject(client, token, before, titles, startedAt, completedAt, diagnostics = {}) {
    const expectedTitles = new Set((Array.isArray(titles) ? titles : [titles])
      .map(value => this.normalizeTitle(this.text(value))).filter(Boolean))
    if (!before || !expectedTitles.size) {
      diagnostics.reason = 'The account snapshot or imported title is missing.'
      return undefined
    }
    const deadline = Date.now() + this.discoveryTimeoutMs
    for (let attempt = 0; attempt < this.lookupAttempts && Date.now() < deadline; attempt++) {
      try {
        const records = await client.listResearchObjects(before.owner, await token(), {
          timeoutMs: Math.max(1, Math.min(this.lookupTimeoutMs, deadline - Date.now())),
        })
        const candidates = new Map()
        const rejected = { existing: 0, title: 0, owner: 0, timestamp: 0, link: 0 }
        const otherTitles = new Set()
        for (const record of records) {
          const identifier = this.text(record.identifier)
          const id = identifier && this.extractIdentifier(identifier)
          if (!id || before.ids.has(id)) { rejected.existing++; continue }
          if (!expectedTitles.has(this.normalizeTitle(this.text(record.title)))) {
            rejected.title++
            if (otherTitles.size < 3) otherTitles.add(this.text(record.title) || '(empty title)')
            continue
          }
          const owner = this.object(record.owner)
          const ownerValues = owner ? [owner.username, owner.email, owner.id, owner.identifier] : [record.owner]
          if (!ownerValues.some(value => before.identities.has(this.text(value)?.toLowerCase()))) { rejected.owner++; continue }
          const created = Date.parse(record.created_on)
          // Allow small clock differences, while excluding unrelated/older records.
          if (!Number.isFinite(created) || created < startedAt - 60000 || created > completedAt + 60000) { rejected.timestamp++; continue }
          const link = this.text(record.shared_link)
          let validLink = false
          try { validLink = link && ['https:', 'http:'].includes(new URL(link).protocol) } catch { /* Skip this record, not the entire search. */ }
          if (!validLink) { rejected.link++; continue }
          candidates.set(id, { identifier: id, title: this.text(record.title), shared_link: link })
        }
        if (candidates.size === 1) return candidates.values().next().value
        if (candidates.size > 1) {
          diagnostics.reason = 'Several newly imported Research Objects match; no ID was guessed.'
          return undefined
        }
        diagnostics.reason = `ROHub search returned ${records.length} record(s) but no unique matching import (existing/invalid IDs: ${rejected.existing}, title mismatch: ${rejected.title}, owner mismatch: ${rejected.owner}, timestamp mismatch: ${rejected.timestamp}, missing/invalid link: ${rejected.link}).`
        if (otherTitles.size) diagnostics.reason += ` New record title(s): ${JSON.stringify([...otherTitles])}; expected a crate or requested title: ${JSON.stringify([...expectedTitles])}.`
      } catch (error) {
        // Search indexes and API requests may briefly fail after an import.
        // A failed attempt must not terminate all remaining retries.
        diagnostics.reason = `ROHub ID lookup failed: ${error.message}`
      }
      if (attempt + 1 < this.lookupAttempts && Date.now() + this.lookupDelayMs < deadline) await this.sleep(this.lookupDelayMs)
    }
    return undefined
  }

  async waitForImport(client, jobId, token, progress) {
    for (let attempt = 0; attempt < this.maxJobPolls; attempt++) {
      const job = await client.getJob(jobId, await token())
      const status = this.text(job?.status)?.toUpperCase()
      if (status === 'SUCCESS' || status === 'WARNING') return job
      if (status === 'FAILURE' || status === 'REVOKED') {
        throw new Error(`ROHub import job ${jobId} failed: ${JSON.stringify(job.output ?? job.error ?? status)}`)
      }
      if (!['PENDING', 'STARTED', 'RETRY', 'PROGRESS', 'RECEIVED', 'RUNNING'].includes(status)) {
        throw new Error(`ROHub returned an unrecognized import job status: ${status || '(missing)'}.`)
      }
      progress.report({ message: `Waiting for ROHub ZIP import (${status.toLowerCase()})...`, completedSteps: 2, totalSteps: 3 })
      if (attempt + 1 < this.maxJobPolls) await this.sleep(this.pollIntervalMs)
    }
    throw new Error(`ROHub import job ${jobId} is still running. Check its status before starting another export.`)
  }

  rewritePackagedIds(value, ids) {
    if (Array.isArray(value)) value.forEach(child => this.rewritePackagedIds(child, ids))
    else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if (key === '@id' && ids.has(child)) value[key] = ids.get(child)
        else this.rewritePackagedIds(child, ids)
      }
    }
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

module.exports = { RohubCreateOperation }
