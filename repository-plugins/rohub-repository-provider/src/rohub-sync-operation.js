// Copyright (C) 2026 SZTAKI. SPDX-License-Identifier: Apache-2.0
const fs = require('node:fs/promises')
const path = require('node:path')
const { RohubCreateOperation } = require('./rohub-create-operation')
const { readCrateMetadata, meaningful, keywordsFromApi } = require('./rohub-metadata')
const { hashFile } = require('./rohub-file-state')

const GENERATED = new Set(['ro-crate-metadata.json', 'ro-crate-preview.html'])

class RohubSyncOperation extends RohubCreateOperation {
  async execute(input, progress = { report() {} }) {
    const repository = this.object(input?.repository)
    const target = this.object(input?.exportTarget)
    const id = this.extractIdentifier(this.text(target?.pid) || '')
    if (!repository?.id || !repository.baseUrl || !id) {
      throw new Error('Sync requires a linked ROHub Research Object ID.')
    }
    const mode = input?.syncMode || 'complete'
    if (!['complete', 'remote-additions', 'local-additions'].includes(mode)) {
      throw new Error('The ROHub synchronization mode is invalid.')
    }
    const root = this.workspaceRoot()
    if (root.scheme !== 'file') throw new Error('ROHub sync requires a local workspace.')
    const entries = await this.readExportLog(this.vscode.Uri.joinPath(root, '.rockit', 'export-log.json'))
    const entry = entries.find(e => (target.recordId ? e.recordId === target.recordId : e.mappingFile === target.mappingFile) &&
      (e.repositoryId ? e.repositoryId === repository.id : e.repository === this.normalizeBaseUrl(repository.baseUrl)) &&
      this.extractIdentifier(this.text(e.pid) || '') === id)
    if (!entry) throw new Error('The selected ROHub export no longer exists in this workspace. Refresh the repository list.')

    const client = this.clientFactory(repository)
    const token = () => this.authentication.accessToken(input)
    progress.report({ messageKey: 'readingRohubMetadata', message: 'Reading ROHub metadata...', completedSteps: 0, totalSteps: 3 })
    const ro = await client.getResearchObject(id, await token())
    const keywords = keywordsFromApi(await client.getKeywords(id, await token()))
    // The ZIP-imported Schema.org graph can contain authors (including
    // organisations), descriptions and keywords that ROHub's narrower native
    // endpoints do not expose. Project those supported values instead of
    // returning or merging the repository-generated graph itself.
    const generated = await readCrateMetadata(
      await client.downloadCrateMetadata(id, await token()), { includeAuthors: false })
    const license = await client.getLicense(id, await token())
    const resources = await client.listResources(id, await token())
    const paths = new Set()
    const files = []
    for (const resource of resources) {
      if (resource.url) continue // External links have no local payload.
      const filePath = safePath(resource.path)
      if (!filePath || paths.has(filePath.toLowerCase())) throw new Error('ROHub returned an ambiguous or unsafe resource path. No local files were changed.')
      paths.add(filePath.toLowerCase())
      if (GENERATED.has(filePath.toLowerCase())) continue
      if (!resource.download_url) throw new Error(`ROHub did not provide a download URL for ${filePath}. No local files were changed.`)
      files.push({ path: filePath, downloadUrl: resource.download_url,
        identifier: resource.identifier, sharedLink: resource.shared_link,
        title: resource.title ?? resource.name, description: resource.description })
    }
    for (const file of files) await validateDestination(root.fsPath, file.path)

    const stageRoot = path.join(root.fsPath, '.rockit')
    await fs.mkdir(stageRoot, { recursive: true })
    const stage = await fs.mkdtemp(path.join(stageRoot, 'rohub-sync-'))
    const fileState = { version: 2, files: {} }
    let downloaded = 0, replaced = 0, kept = 0
    const changed = []
    try {
      progress.report({ messageKey: 'downloadingRohubResources', message: 'Downloading ROHub resources...', completedSteps: 1, totalSteps: 3 })
      for (let index = 0; index < files.length; index++) {
        const file = files[index]
        const localPath = path.resolve(root.fsPath, ...file.path.split('/'))
        const exists = await fileExists(localPath)
        if (mode === 'remote-additions' && exists) {
          const baseline = entry.rohubFileState?.files?.[file.path]?.sha256
          if (typeof baseline === 'string' && /^[a-f0-9]{64}$/.test(baseline)) fileState.files[file.path] = { sha256: baseline }
          kept++
          continue
        }
        const destination = path.join(stage, String(index))
        fileState.files[file.path] = { sha256: await client.downloadResource(file.downloadUrl, destination, await token()) }
        file.stagedPath = destination
        if (exists && await hashFile(localPath) === fileState.files[file.path].sha256) {
          file.stagedPath = undefined
          kept++
        } else file.existed = exists
      }
      progress.report({ messageKey: 'applyingDownloadedResources', message: 'Applying downloaded resources...', completedSteps: 2, totalSteps: 3 })
      for (let index = 0; index < files.length; index++) {
        const file = files[index]
        if (!file.stagedPath) continue
        await validateDestination(root.fsPath, file.path)
        const destination = path.resolve(root.fsPath, ...file.path.split('/'))
        await fs.mkdir(path.dirname(destination), { recursive: true })
        const backup = path.join(stage, `backup-${index}`)
        const existed = await fileExists(destination)
        if (existed) await fs.copyFile(destination, backup)
        changed.push({ destination, backup: existed ? backup : undefined })
        await fs.copyFile(file.stagedPath, destination)
        if (file.existed) replaced++
        else downloaded++
      }
      progress.report({ messageKey: 'rohubResourcesDownloaded', message: 'ROHub resources downloaded; updating local metadata...', completedSteps: 3, totalSteps: 3 })
      return { providerId: 'rohub', remoteId: id, landingPage: entry.target,
        recordId: entry.recordId, mappingFile: entry.mappingFile,
        nativeMetadata: { title: ro.title,
          description: meaningful(ro.description) ? ro.description : generated.description,
          researchAreas: ro.research_areas || [],
          keywords: generated.keywords !== undefined ? generated.keywords : keywords,
          license: license?.url || license?.identifier || null },
        resources: files.map(({ path, identifier, sharedLink, title, description }) =>
          ({ path, identifier, sharedLink, title, description })),
        rohubFileState: fileState, downloadedFileCount: downloaded,
        replacedFileCount: replaced, keptLocalFileCount: kept, metadataSource: mode }
    } catch (error) {
      for (const file of changed.reverse()) {
        if (file.backup) await fs.copyFile(file.backup, file.destination)
        else await fs.rm(file.destination, { force: true })
      }
      throw error
    } finally {
      await fs.rm(stage, { recursive: true, force: true })
    }
  }
}

async function fileExists(file) {
  try { await fs.stat(file); return true } catch (error) { if (error.code === 'ENOENT') return false; throw error }
}

function safePath(value) {
  if (typeof value !== 'string') return undefined
  const normalized = value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '')
  if (!normalized || /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(normalized) ||
      normalized.split('/').some(part => !part || part === '.' || part === '..' ||
        /[:\0]/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) ||
        ['.rockit', '.git', '.vscode', '.codex'].includes(part.toLowerCase()))) return undefined
  return normalized
}

async function validateDestination(root, relative) {
  let current = path.resolve(root)
  for (const part of relative.split('/')) {
    current = path.join(current, part)
    try {
      const stat = await fs.lstat(current)
      if (stat.isSymbolicLink()) throw new Error(`ROHub resource path passes through a symbolic link: ${relative}`)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
}

module.exports = { RohubSyncOperation }
