// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { normalizeBaseUrl } = require('./invenio-client')

class InvenioTargetOperation {
  constructor({ vscode }) {
    this.vscode = vscode
  }

  async list(input) {
    const repository = input?.repository
    if (!repository || typeof repository !== 'object') {
      throw new Error('The InvenioRDM repository configuration is missing.')
    }
    const rootUri = this.vscode.workspace.workspaceFolders?.[0]?.uri
    if (!rootUri) return []
    const logUri = this.vscode.Uri.joinPath(rootUri, '.rockit', 'export-log.json')
    let entries
    try {
      entries = JSON.parse(new TextDecoder().decode(await this.vscode.workspace.fs.readFile(logUri)))
    } catch { return [] }
    if (!Array.isArray(entries)) return []
    const baseUrl = normalizeBaseUrl(repository.baseUrl)
    const latest = new Map()
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || !entry.mappingFile) continue
      if (entry.repositoryId ? entry.repositoryId !== repository.id : entry.repository !== baseUrl) continue
      if (!entry.pid || !entry.target) continue
      latest.set(entry.mappingFile, {
        pid: String(entry.pid),
        target: entry.target,
        repository: entry.repository,
        repositoryId: entry.repositoryId,
        mappingFile: entry.mappingFile,
        crosswalkFile: entry.crosswalkFile,
        syncType: entry.syncType,
        remoteState: entry.remoteState,
        status: entry.status,
        errorMessage: entry.errorMessage,
        lastSuccessfulActionAt: entry.lastSuccessfulActionAt,
        datasetName: entry.datasetName,
      })
    }
    return Array.from(latest.values()).sort((a, b) =>
      (b.lastSuccessfulActionAt || '').localeCompare(a.lastSuccessfulActionAt || ''))
  }
}

module.exports = { InvenioTargetOperation }
