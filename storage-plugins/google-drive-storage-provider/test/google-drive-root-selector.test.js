// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const assert = require('node:assert/strict')

const { FOLDER_MIME_TYPE } = require('../src/google-drive-api-client')
const { GoogleDriveRootSelector } = require('../src/google-drive-root-selector')

function createSelector(picks, status = { state: 'connected', account: { id: 'a-1' } }) {
  const showQuickPick = jest.fn(async () => picks.shift())
  const apiClient = {
    listChildren: jest.fn(async (parentId) =>
      parentId === 'root'
        ? [
            { id: 'file-1', name: 'File', mimeType: 'text/plain' },
            { id: 'native-1', name: 'Notes', mimeType: 'application/vnd.google-apps.document' },
            { id: 'shortcut-1', name: 'Shortcut', mimeType: 'application/vnd.google-apps.shortcut' },
            { id: 'folder-2', name: 'Zoo', mimeType: FOLDER_MIME_TYPE },
            { id: 'folder-1', name: 'Árvíz data', mimeType: FOLDER_MIME_TYPE },
          ]
        : [],
    ),
  }
  const oauthClient = { getConnectionStatus: jest.fn(async () => status) }
  const fileSystemProvider = {
    isSupportedEntry: (file) => file.mimeType !== 'application/vnd.google-apps.shortcut',
    virtualName: (name, mimeType) => mimeType === 'application/vnd.google-apps.document' ? `${name}.docx` : name,
  }
  return {
    apiClient,
    oauthClient,
    selector: new GoogleDriveRootSelector(
      { window: { showQuickPick } },
      apiClient,
      oauthClient,
      fileSystemProvider,
    ),
    showQuickPick,
  }
}

describe('GoogleDriveRootSelector', () => {
  test('browses Drive folders and returns a stable mounted-root result', async () => {
    const fixture = createSelector([
      { action: 'folder', folder: { id: 'folder-1', name: 'Árvíz data' } },
      { action: 'select', folder: { id: 'folder-1', name: 'Árvíz data' } },
    ])

    await expect(fixture.selector.selectRoot({ purpose: 'workspace' })).resolves.toEqual({
      cancelled: false,
      root: {
        providerId: 'google-drive',
        accountId: 'a-1',
        rootId: 'folder-1',
        name: 'Árvíz data',
        uri: 'gdrive://drive/folder-1/%C3%81rv%C3%ADz%20data',
      },
    })
    expect(fixture.apiClient.listChildren.mock.calls.map(([id]) => id)).toEqual([
      'root',
      'folder-1',
    ])
    const firstItems = fixture.showQuickPick.mock.calls[0][0]
    assert.equal(
      firstItems.some((item) => item.folder?.id === 'file-1'),
      false,
    )
    assert.deepEqual(
      firstItems.filter((item) => item.action === 'folder').map((item) => item.folder.id),
      ['folder-1', 'folder-2'],
    )
  })

  test('returns cancellation without changing authorization', async () => {
    const fixture = createSelector([undefined])
    await expect(
      fixture.selector.selectRoot({ purpose: 'data-source' }),
    ).resolves.toEqual({ cancelled: true })
  })

  test('selects a supported file as a data source and hides shortcuts', async () => {
    const fixture = createSelector([{ action: 'file', file: { id: 'native-1', name: 'Notes.docx' } }])
    await expect(fixture.selector.selectRoot({ purpose: 'data-source' })).resolves.toEqual({
      cancelled: false,
      root: {
        providerId: 'google-drive', accountId: 'a-1', rootId: 'native-1',
        name: 'Notes.docx', uri: 'gdrive://drive/native-1/Notes.docx',
      },
    })
    const items = fixture.showQuickPick.mock.calls[0][0]
    assert.equal(items.some((item) => item.file?.id === 'shortcut-1'), false)
    assert.deepEqual(items.filter((item) => item.action === 'file').map((item) => item.file.id),
      ['file-1', 'native-1'])
  })

  test('returns structured authentication and validation errors', async () => {
    const disconnected = createSelector([], { state: 'disconnected' })
    await expect(
      disconnected.selector.selectRoot({ purpose: 'workspace' }),
    ).rejects.toMatchObject({ code: 'authentication-required', retryable: false })
    await expect(
      disconnected.selector.selectRoot({ purpose: 'invalid' }),
    ).rejects.toMatchObject({ code: 'invalid-request' })
  })
})
