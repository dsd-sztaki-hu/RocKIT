// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { FOLDER_MIME_TYPE, GoogleDriveApiError } = require('./google-drive-api-client')

const PROVIDER_ID = 'google-drive'

/** Owns the Google Drive-specific browser shown by selectRoot. */
class GoogleDriveRootSelector {
  constructor(vscode, apiClient, oauthClient, fileSystemProvider) {
    this.vscode = vscode
    this.apiClient = apiClient
    this.oauthClient = oauthClient
    this.fileSystemProvider = fileSystemProvider
  }

  async selectRoot(input) {
    if (input?.purpose !== 'workspace' && input?.purpose !== 'data-source') {
      throw new GoogleDriveApiError(
        'invalid-request',
        'A Google Drive selection purpose is required.',
        { retryable: false },
      )
    }
    const status = await this.oauthClient.getConnectionStatus()
    if (status.state !== 'connected') {
      throw new GoogleDriveApiError(
        status.state === 'expired' ? 'authentication-expired' : 'authentication-required',
        'Connect Google Drive before choosing a location.',
        { retryable: false },
      )
    }

    const stack = [{ id: 'root', name: 'My Drive' }]
    while (stack.length > 0) {
      const current = stack.at(-1)
      const entries = (await this.apiClient.listChildren(current.id))
        .filter((file) => !file.trashed && this.fileSystemProvider.isSupportedEntry(file))
        .sort((left, right) => left.name.localeCompare(right.name))
      const folders = entries.filter((file) => file.mimeType === FOLDER_MIME_TYPE)
      const files = input.purpose === 'data-source'
        ? entries.filter((file) => file.mimeType !== FOLDER_MIME_TYPE)
        : []
      const selectLabel =
        input.purpose === 'workspace'
          ? `$(check) Open “${current.name}” as RO-Crate`
          : `$(add) Add “${current.name}” as data source`
      const items = [
        {
          label: selectLabel,
          action: 'select',
          folder: current,
          alwaysShow: true,
        },
        ...(stack.length > 1
          ? [{ label: '$(arrow-left) Back', action: 'back', alwaysShow: true }]
          : []),
        ...folders.map((folder) => ({
          label: `$(folder) ${folder.name}`,
          description: 'Browse folder',
          action: 'folder',
          folder: { id: folder.id, name: folder.name },
        })),
        ...files.map((file) => ({
          label: `$(file) ${this.fileSystemProvider.virtualName(file.name, file.mimeType)}`,
          description: 'Add file as data source',
          action: 'file',
          file: { id: file.id, name: this.fileSystemProvider.virtualName(file.name, file.mimeType) },
        })),
      ]
      const selected = await this.vscode.window.showQuickPick(items, {
        title: input.purpose === 'data-source'
          ? 'Choose a Google Drive file or folder'
          : 'Choose a Google Drive folder',
        placeHolder: stack.map((folder) => folder.name).join(' / '),
        matchOnDescription: true,
      })
      if (!selected) return { cancelled: true }
      if (selected.action === 'back') {
        stack.pop()
      } else if (selected.action === 'folder') {
        stack.push(selected.folder)
      } else {
        const root = selected.action === 'file' ? selected.file : selected.folder
        return {
          cancelled: false,
          root: {
            providerId: PROVIDER_ID,
            ...(status.account?.id ? { accountId: status.account.id } : {}),
            rootId: root.id,
            name: root.name,
            uri: this.rootUri(root),
          },
        }
      }
    }
    return { cancelled: true }
  }

  rootUri(root) {
    return `gdrive://drive/${encodeURIComponent(root.id)}/${encodeURIComponent(root.name)}`
  }
}

module.exports = { GoogleDriveRootSelector }
