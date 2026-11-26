// Copyright (C) 2026 SZTAKI. SPDX-License-Identifier: Apache-2.0
const path = require('node:path')
const { RohubCreateOperation } = require('./rohub-create-operation')
const { captureFileState, validFileState } = require('./rohub-file-state')
const { readCrateMetadata } = require('./rohub-metadata')
const { RohubMetadataUpdate, UpdateCancelled } = require('./rohub-metadata-update')

const GENERATED_FILES = new Set(['ro-crate-metadata.json', 'ro-crate-preview.html'])
class RohubUpdateOperation extends RohubCreateOperation {
  async execute(input, progress = { report() {} }) {
    const repository = input?.repository, target = input?.exportTarget
    const id = this.extractIdentifier(this.text(target?.pid) || '')
    if (!repository?.id || !repository.baseUrl || !id) throw new Error('Update requires a linked ROHub Research Object ID. Link the existing RO before updating it.')
    const root = this.workspaceRoot()
    if (root.scheme !== 'file') throw new Error('ROHub update requires a local workspace.')
    const entries = await this.readExportLog(this.vscode.Uri.joinPath(root, '.rockit', 'export-log.json'))
    const entry = entries.find(e => (target.recordId ? e.recordId === target.recordId : e.mappingFile === target.mappingFile) &&
      (e.repositoryId ? e.repositoryId === repository.id : e.repository === this.normalizeBaseUrl(repository.baseUrl)) &&
      this.extractIdentifier(this.text(e.pid) || '') === id)
    if (!entry) throw new Error('The selected ROHub export no longer exists in this workspace. Refresh the repository list.')
    const local = this.parseCrate(await this.readFile(this.vscode.Uri.joinPath(root, 'ro-crate-metadata.json'), 'Could not read RO-Crate metadata.'))
    progress.report({ messageKey: 'readingLocalMetadata', message: 'Reading the local RO-Crate metadata...' })
    const desired = await readCrateMetadata(local)
    const files = (await this.collectFiles(root, local)).filter(f => !GENERATED_FILES.has(f.entryPath))
    const current = await captureFileState(files)
    const saved = entry.rohubFileState || entry.rohubLocalState
    const previous = validFileState(saved) ? saved : undefined
    const client = this.clientFactory(repository), token = () => this.authentication.accessToken(input)
    const ro = await client.getResearchObject(id, await token())
    if (ro.read_only) throw new Error('This ROHub Research Object is read-only.')
    const metadata = new RohubMetadataUpdate({ client, token, id, ui: this.vscode.window, progress, sleep: this.sleep })
    let plan
    try { plan = await metadata.prepare(desired, ro, input.rohubOptions) }
    catch (error) { if (error instanceof UpdateCancelled) return { cancelled: true }; throw error }
    const resources = await client.listResources(id, await token())
    const remote = new Map()
    for (const resource of resources) {
      if (resource.url) continue
      const key = remotePath(resource.path)
      if (!key || !resource.identifier || remote.has(key)) throw new Error('ROHub returned ambiguous or missing file paths/IDs. No remote changes were made.')
      remote.set(key, resource)
    }
    const removed = [...remote.entries()]
      .filter(([filePath]) => !Object.hasOwn(current.files, filePath) && !GENERATED_FILES.has(filePath))
      .map(([filePath, resource]) => ({ filePath, resource }))
    const changes = []
    for (const file of files) {
      progress.report({ messageKey: 'comparingItem', message: 'Comparing {0}...', messageArgs: [file.entryPath] })
      const resource = remote.get(file.entryPath)
      const fields = {}
      for (const source of file.entityIds) for (const [key, value] of Object.entries(desired.files.get(source) || {})) {
        if (Object.hasOwn(fields, key) && fields[key] !== value) throw new Error(`Local file entities disagree on ${key} for ${file.entryPath}. No remote changes were made.`)
        fields[key] = value
      }
      const changed = Object.fromEntries(Object.entries(fields).filter(([key, value]) => value !==
        (key === 'title' ? resource?.title ?? resource?.name ?? '' : resource?.[key] ?? '')))
      let contentChanged = !resource
      if (resource) {
        if (previous?.files[file.entryPath]) contentChanged = previous.files[file.entryPath].sha256 !== current.files[file.entryPath].sha256
        else {
          if (!resource.download_url) throw new Error(`ROHub did not provide a download URL for ${file.entryPath}.`)
          contentChanged = await client.resourceHash(resource.download_url, await token()) !== current.files[file.entryPath].sha256
        }
      }
      changes.push({ file, resource, fields, changed, contentChanged })
    }
    const folders = changes.some(c => !c.resource) ? await client.listFolders(id, await token()) : []
    const folderIds = new Map()
    for (const folder of folders) {
      const key = remotePath(folder.path)
      if (!key || !folder.identifier || folderIds.has(key)) throw new Error('ROHub returned ambiguous folder paths. No remote changes were made.')
      folderIds.set(key, folder.identifier)
    }
    let resourceType
    if (changes.some(c => !c.resource)) {
      const enums = await client.authorizedJson('enums/', await token(), 'ROHub resource type lookup failed')
      resourceType = ['File', 'Data', 'Resource'].map(name => enums.resource_type?.find(v => typeof v === 'string' && v.toLowerCase() === name.toLowerCase())).find(Boolean)
      if (!resourceType) throw new Error('ROHub did not advertise a supported file resource type. No remote changes were made.')
    }
    const ensureFolder = async directory => {
      if (!directory || directory === '.') return undefined
      if (folderIds.has(directory)) return folderIds.get(directory)
      const parent = await ensureFolder(path.posix.dirname(directory))
      const folder = await client.createFolder(id, { name: path.posix.basename(directory), ...(parent ? { parent_folder: parent } : {}) }, await token())
      if (!folder?.identifier) throw new Error(`ROHub did not return an ID for folder ${directory}.`)
      folderIds.set(directory, folder.identifier)
      return folder.identifier
    }
    // Drop obsolete graph-version/metadata fingerprints; only file hashes remain.
    const { rohubGraphSyncVersion: _graph, rohubLocalState: _legacy, rohubFileState: _state, ...record } = entry
    const oldFiles = previous ? { version: 2, files: Object.fromEntries(Object.entries(previous.files).map(([name, value]) => [name, { sha256: value.sha256 }])) } : undefined
    const persist = (status, errorMessage) => this.writeLinkLog(root, { ...record, syncType: 'update', status, errorMessage,
      rohubGraphSyncVersion: undefined, rohubLocalState: undefined,
      ...(status === 'success' ? { rohubFileState: current, lastSuccessfulActionAt: this.now().toISOString(), datasetName: plan.core.title }
        : oldFiles ? { rohubFileState: oldFiles } : {}),
    })
    let uploaded = 0, metadataCount = 0, deleted = 0
    let fileWrites = 0
    try {
      await persist('cancelled')
      metadataCount += await metadata.apply(progress)
      // Native and generated metadata must agree before uploading any payload.
      let generated = await metadata.verify(progress, metadataCount > 0)
      for (const change of changes) {
        const { file, resource, contentChanged, changed, fields } = change
        let identifier = resource?.identifier
        if (contentChanged) {
          progress.report({ messageKey: 'uploadingItem', message: 'Uploading {0}...', messageArgs: [file.entryPath] })
          const folder = resource ? undefined : await ensureFolder(path.posix.dirname(file.entryPath))
          const result = await client.uploadResource(id, identifier, file.uri.fsPath,
            resource ? changed : { ro: id, type: resourceType, folder, ...fields }, await token())
          identifier ||= result?.identifier
          if (!identifier) throw new Error(`ROHub did not return an ID for ${file.entryPath}.`)
          uploaded++
        } else if (Object.keys(changed).length) {
          progress.report({ messageKey: 'updatingFileMetadata', message: 'Updating metadata for {0}...', messageArgs: [file.entryPath] })
          await client.updateResource(identifier, changed, await token())
          metadataCount++
        } else continue
        progress.report({ messageKey: 'verifyingItem', message: 'Verifying {0}...', messageArgs: [file.entryPath] })
        const stored = await client.getResource(identifier, await token())
        for (const [key, value] of Object.entries(fields)) {
          if ((key === 'title' ? stored.title ?? stored.name ?? '' : stored[key] ?? '') !== value) throw new Error(`ROHub did not retain the ${key} for ${file.entryPath}.`)
        }
        if (contentChanged && (!stored.download_url || await client.resourceHash(stored.download_url, await token()) !== current.files[file.entryPath].sha256)) {
          throw new Error(`ROHub file content verification failed for ${file.entryPath}.`)
        }
        change.verified = stored
        fileWrites++
      }
      for (const { filePath, resource } of removed) {
        progress.report({ messageKey: 'removingFromRohub', message: 'Removing {0} from ROHub...', messageArgs: [filePath] })
        await client.deleteResource(resource.identifier, await token())
        deleted++
        fileWrites++
      }
      if (removed.length) {
        const remaining = await client.listResources(id, await token())
        if (remaining.some(resource => removed.some(change =>
          change.resource.identifier === resource.identifier || change.filePath === remotePath(resource.path)))) {
          throw new Error('ROHub still contains a removed file.')
        }
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        if (fileWrites || attempt) {
          progress.report({ messageKey: 'verifyingGeneratedFileMetadata', message: 'Verifying file metadata in the generated RO-Crate...' })
          generated = await readCrateMetadata(await client.downloadCrateMetadata(id, await token()))
        }
        let mismatch
        for (const { filePath, resource } of removed) {
          const iri = resource.shared_link || `${(ro.shared_link || `https://w3id.org/ro-id/${id}`).replace(/\/$/, '')}/resources/${resource.identifier}`
          if (generated.files.has(iri) || generated.files.has(filePath) || generated.files.has(`./${filePath}`)) {
            mismatch = `The generated RO-Crate still contains removed file ${filePath}.`
            break
          }
        }
        for (const change of changes) {
          if (mismatch) break
          const { file, fields } = change, resource = change.verified || change.resource
          const iri = resource.shared_link || `${(ro.shared_link || `https://w3id.org/ro-id/${id}`).replace(/\/$/, '')}/resources/${resource.identifier}`
          const actual = generated.files.get(iri) || generated.files.get(file.entryPath) || generated.files.get(`./${file.entryPath}`)
          if (!actual) { mismatch = `The generated RO-Crate does not contain ${file.entryPath}.`; break }
          for (const [key, value] of Object.entries(fields)) if (actual[key] !== value) {
            mismatch = `The generated RO-Crate does not reflect the ${key} update for ${file.entryPath}.`; break
          }
          if (mismatch) break
        }
        if (!mismatch) break
        if (attempt === 2) throw new Error(mismatch)
        await this.sleep(500 * (attempt + 1))
      }
      await persist('success')
      progress.report(uploaded || metadataCount || deleted
        ? {
            messageKey: 'rohubUpdateVerified',
            message: 'ROHub Update verified: {0} file upload(s), {1} file removal(s), {2} metadata operation(s).',
            messageArgs: [uploaded, deleted, metadataCount],
          }
        : {
            messageKey: 'noSupportedChanges',
            message: 'No supported metadata or file changes found. No uploads were made.',
          })
      const skippedAuthors = plan.skippedAuthors || []
      const warnings = []
      if (skippedAuthors.length) {
        warnings.push(`Skipped authors: ${skippedAuthors.map(author => `${author.name} (${author.reason})`).join('; ')}. Add or resolve these people in ROHub’s People & organizations editor, then retry the update.`)
      }
      if (warnings.length) this.vscode.window.showWarningMessage(`ROHub update completed. ${warnings.join(' ')}`)
      return { providerId: 'rohub', remoteId: id, landingPage: entry.target, uploadedFileCount: uploaded, removedFileCount: deleted, updatedMetadataCount: metadataCount, skippedAuthors, warnings }
    } catch (error) {
      await persist('failed', `Update was not fully verified; some changes may already be applied. ${error.message}`)
      throw new Error(`ROHub Update was not fully verified. ${error.message} Retry after resolving the error; the successful file baseline has not advanced.`, { cause: error })
    }
  }
}
function remotePath(value) {
  if (typeof value !== 'string') return undefined
  const result = value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '')
  return result && !/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(result) && !result.split('/').some(p => !p || p === '.' || p === '..') ? result : undefined
}
module.exports = { RohubUpdateOperation }
