// Copyright (C) 2026 SZTAKI. SPDX-License-Identifier: Apache-2.0

const path = require('node:path')
const { RohubApiError, normalizeApiBaseUrl, rohubPortalUrl } = require('./rohub-client')
const { RohubLinkOperation } = require('./rohub-link-operation')
const { createRohubZip } = require('./rohub-zip-package')
const { captureFileState } = require('./rohub-file-state')
const { meaningful, keywordsFromApi, sameSet } = require('./rohub-metadata')
const { prepareRohubExport, verifyRohubExport } = require('./rohub-export-options')

const METADATA_FILE = 'ro-crate-metadata.json'

class RohubCreateOperation extends RohubLinkOperation {
  constructor(options) {
    super(options)
    this.createZip = options.createZip || createRohubZip
    this.sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)))
    this.pollIntervalMs = options.pollIntervalMs ?? 2000
    this.maxJobPolls = options.maxJobPolls ?? 900
    this.maxJobLookupErrors = options.maxJobLookupErrors ?? 3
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
    const annotationBody = this.object(input?.annotationBody)
    if (!annotationBody) throw new Error('ROHub export requires crosswalk-produced JSON-LD metadata.')
    const annotationMetadata = this.annotationCore(annotationBody)
    const client = this.clientFactory(repository)
    const token = () => this.authentication.accessToken(input)
    const nativeDetails = await prepareRohubExport({
      vscode: this.vscode, client, token, metadata: annotationMetadata,
      accessMode: input?.accessMode,
      researchAreas: input?.researchAreas,
    })
    if (!nativeDetails) return { cancelled: true }
    progress.report({ messageKey: 'preparingRohubZip', message: 'Preparing RO-Crate ZIP for ROHub...', completedSteps: 0, totalSteps: 3 })
    const files = await this.collectFiles(rootUri, crate)
    const preview = this.vscode.Uri.joinPath(rootUri, 'ro-crate-preview.html')
    if (!files.some(file => file.entryPath === 'ro-crate-preview.html') && await this.exists(preview)) {
      files.push({ entryPath: 'ro-crate-preview.html', uri: preview, entityIds: ['ro-crate-preview.html'] })
    }
    const uploadCrate = JSON.parse(JSON.stringify(annotationBody))
    const rewrittenIds = new Map(files.flatMap(file => file.entityIds.map(id => [id, file.entryPath])))
    this.rewritePackagedIds(uploadCrate, rewrittenIds)
    const directories = this.graph(crate).filter(entity => this.hasType(entity, 'Dataset'))
      .map(entity => this.relativePath(entity['@id'])).filter(Boolean)
    await this.readExportLog(this.vscode.Uri.joinPath(rootUri, '.rockit', 'export-log.json'))
    const titles = this.importTitles(crate)
    if (!titles.length) throw new Error('ROHub export requires a root dataset title for import discovery.')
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
      progress.report({ messageKey: 'checkingRohubObjects', message: 'Checking existing ROHub Research Objects...', completedSteps: 0, totalSteps: 3 })
      const before = await this.captureResearchObjects(client, token)
      const uploadStartedAt = this.now().getTime()
      progress.report({ messageKey: 'uploadingRohubZip', message: 'Uploading RO-Crate ZIP to ROHub...', completedSteps: 1, totalSteps: 3 })
      const upload = await client.uploadCrate(archive.zipPath, await token())
      const jobId = this.requireIdentifier(upload, 'ZIP import job')
      entry = {
        importJobId: jobId,
        target: rohubPortalUrl(repository.baseUrl),
        importJobUrl: `${normalizeApiBaseUrl(repository.baseUrl)}jobs/${encodeURIComponent(jobId)}/`,
        repository: this.normalizeBaseUrl(repository.baseUrl), repositoryId: repository.id,
        recordId: `rohub-import:${jobId}`, syncType: 'create', remoteState: 'importing',
        datasetName: titles[0],
        ...(this.text(input?.crosswalkId) ? { crosswalkFile: this.text(input.crosswalkId) } : {}),
      }
      await persist('cancelled')
      const job = await this.waitForImport(client, jobId, token, progress)
      entry.remoteState = 'imported'
      if (job.warnings) entry.importWarnings = job.warnings
      // Native keyword setup needs the actual RO ID, never the import job ID.
      progress.report({ messageKey: 'findingImportedObject', message: 'Looking for the imported Research Object...', completedSteps: 2, totalSteps: 3 })
      const discovery = {}
      const researchObject = await this.findImportedResearchObject(client, token, before,
        titles,
        uploadStartedAt, this.now().getTime(), discovery)
      if (researchObject) {
        entry.pid = researchObject.identifier
        entry.target = researchObject.shared_link
        entry.datasetName = researchObject.title || entry.datasetName
      }
      if (!entry.pid) {
        entry.remoteState = 'metadata-pending'
        throw new Error(`The ZIP import completed, but the Research Object could not be identified for keyword verification. ${discovery.reason || ''} The import job is recorded; check ROHub before exporting again`)
      }
      entry.remoteState = 'verifying-metadata'
      await persist('cancelled')
      const storedCore = await client.getResearchObject(entry.pid, await token())
      const editors = (storedCore.editors || []).map(value => typeof value === 'string' ? value : value.username)
      const detailsChanged = storedCore.title !== nativeDetails.title ||
        storedCore.description !== nativeDetails.description ||
        !sameSet(storedCore.research_areas || [], nativeDetails.research_areas) ||
        storedCore.access_mode !== nativeDetails.access_mode ||
        (nativeDetails.editors && !sameSet(editors, nativeDetails.editors))
      if (detailsChanged) {
        progress.report({ messageKey: 'settingRohubDetails', message: 'Setting ROHub details...', completedSteps: 2, totalSteps: 3 })
        await client.updateResearchObject(entry.pid, nativeDetails, await token())
      }
      const verifiedCore = detailsChanged
        ? await client.getResearchObject(entry.pid, await token())
        : storedCore
      verifyRohubExport(verifiedCore, nativeDetails)
      entry.datasetName = nativeDetails.title
      const keywords = this.annotationKeywords(annotationBody)
      if (keywords.length) {
        progress.report({ messageKey: 'settingRohubKeywords', message: 'Setting ROHub keywords...', completedSteps: 2, totalSteps: 3 })
        await client.setKeywords(entry.pid, keywords, await token())
        const stored = keywordsFromApi(await client.getKeywords(entry.pid, await token()))
        if (!sameSet(stored, keywords)) throw new Error('ROHub did not retain the exported keywords.')
      }
      entry.remoteState = 'metadata-imported'
      entry.rohubFileState = fileState
      await persist('success')
      progress.report({ messageKey: 'rohubImportComplete', message: 'ROHub ZIP import complete.', completedSteps: 3, totalSteps: 3 })
      return { providerId: 'rohub', importJobId: jobId, jobUrl: entry.importJobUrl,
        remoteId: entry.pid, landingPage: entry.target,
        uploadedFileCount: files.length, warnings: job.warnings }
    } catch (error) {
      if (entry) {
        if (error.importStatusUnknown) entry.remoteState = 'import-status-unknown'
        const message = error instanceof Error ? error.message : String(error)
        await persist('failed', message)
        throw new Error(`ROHub ZIP import stopped (${entry.target}): ${message}. Import state is saved in .rockit/export-log.json.`, { cause: error })
      }
      throw error
    } finally {
      if (archive) await archive.cleanup()
    }
  }

  importTitles(crate) {
    const root = this.graph(crate).find(entity => entity['@id'] === './')
    const values = [root?.title, root?.name].flat().map(value => this.text(value)).filter(Boolean)
    return [...new Set(values)]
  }

  annotationKeywords(body) {
    const root = this.graph(body).find(entity => entity['@id'] === './')
    const values = [root?.['https://schema.org/keywords'], root?.['http://schema.org/keywords'], root?.keywords].flat(2)
    return [...new Set(values.map(value => this.text(value)).filter(Boolean))]
  }

  annotationCore(body) {
    const root = this.graph(body).find(entity => entity['@id'] === './')
    const first = keys => keys.flatMap(key => [root?.[key]].flat()).map(value => this.text(value)).find(meaningful)
    return {
      title: first(['https://schema.org/name', 'http://schema.org/name', 'name',
        'http://purl.org/dc/terms/title', 'title']),
      description: first(['https://schema.org/description', 'http://schema.org/description', 'description']),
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
    let lookupErrors = 0
    for (let attempt = 0; attempt < this.maxJobPolls; attempt++) {
      let job
      try {
        job = await client.getJob(jobId, await token())
        lookupErrors = 0
      } catch (error) {
        if (error instanceof RohubApiError && error.status < 500) throw error
        lookupErrors++
        if (lookupErrors >= this.maxJobLookupErrors) {
          const unresolved = new Error(`ROHub did not answer ${lookupErrors} consecutive import job checks. The ZIP may still be processing; check job ${jobId} before starting another export. Last lookup error: ${error.message}`, { cause: error })
          unresolved.importStatusUnknown = true
          throw unresolved
        }
        progress.report({ messageKey: 'rohubJobRetry', message: 'ROHub job status is temporarily unavailable; retrying...', completedSteps: 2, totalSteps: 3 })
        if (attempt + 1 < this.maxJobPolls) await this.sleep(this.pollIntervalMs)
        continue
      }
      const status = this.text(job?.status)?.toUpperCase()
      if (status === 'SUCCESS' || status === 'WARNING') return job
      if (status === 'FAILURE' || status === 'REVOKED') {
        throw new Error(`ROHub import job ${jobId} failed: ${JSON.stringify(job.output ?? job.error ?? status)}`)
      }
      if (!['PENDING', 'STARTED', 'RETRY', 'PROGRESS', 'RECEIVED', 'RUNNING'].includes(status)) {
        throw new Error(`ROHub returned an unrecognized import job status: ${status || '(missing)'}.`)
      }
      progress.report({ messageKey: 'waitingRohubImport', message: 'Waiting for ROHub ZIP import ({0})...', messageArgs: [status.toLowerCase()], completedSteps: 2, totalSteps: 3 })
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
    // Keep the original crate available as a resource after ROHub imports its ZIP.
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
