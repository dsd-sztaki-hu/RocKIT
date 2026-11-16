// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { FOLDER_MIME_TYPE, GoogleDriveApiError } = require('./google-drive-api-client')

const PROVIDER_ID = 'google-drive'

/** Owns the Google Drive-specific folder browser shown by selectRoot. */
class GoogleDriveRootSelector {
  constructor(vscode, apiClient, oauthClient) {
    this.vscode = vscode
    this.apiClient = apiClient
    this.oauthClient = oauthClient
  }

  async selectRoot(input) {
    if (input?.purpose !== 'workspace' && input?.purpose !== 'data-source') {
      throw new GoogleDriveApiError(
        'invalid-request',
        'A Google Drive folder-selection purpose is required.',
        { retryable: false },
      )
    }
    const status = await this.oauthClient.getConnectionStatus()
    if (status.state !== 'connected') {
      throw new GoogleDriveApiError(
        status.state === 'expired' ? 'authentication-expired' : 'authentication-required',
        'Connect Google Drive before choosing a folder.',
        { retryable: false },
      )
    }

    const stack = [{ id: 'root', name: 'My Drive' }]
    while (stack.length > 0) {
      const current = stack.at(-1)
      const folders = (await this.apiClient.listChildren(current.id))
        .filter((file) => file.mimeType === FOLDER_MIME_TYPE && !file.trashed)
        .sort((left, right) => left.name.localeCompare(right.name))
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
      ]
      const selected = await this.vscode.window.showQuickPick(items, {
        title: 'Choose a Google Drive folder',
        placeHolder: stack.map((folder) => folder.name).join(' / '),
        matchOnDescription: true,
      })
      if (!selected) return { cancelled: true }
      if (selected.action === 'back') {
        stack.pop()
      } else if (selected.action === 'folder') {
        stack.push(selected.folder)
      } else {
        return {
          cancelled: false,
          root: {
            providerId: PROVIDER_ID,
            ...(status.account?.id ? { accountId: status.account.id } : {}),
            rootId: selected.folder.id,
            name: selected.folder.name,
            uri: this.folderUri(selected.folder),
          },
        }
      }
    }
    return { cancelled: true }
  }

  folderUri(folder) {
    return `gdrive://drive/${encodeURIComponent(folder.id)}/${encodeURIComponent(folder.name)}`
  }
}

module.exports = { GoogleDriveRootSelector }
