// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const assert = require('node:assert/strict')

const { GoogleDriveApiError } = require('../src/google-drive-api-client')
const { GoogleDriveChangeSource } = require('../src/google-drive-change-source')

describe('Google Drive change source', () => {
  test('reads a start cursor and traverses every changes page', async () => {
    const apiClient = {
      getStartPageToken: jest.fn(async () => ({ startPageToken: 'start-1' })),
      listChangesPage: jest
        .fn()
        .mockResolvedValueOnce({
          changes: [{ fileId: 'file-1' }],
          nextPageToken: 'page-2',
        })
        .mockResolvedValueOnce({
          changes: [{ fileId: 'file-2', removed: true }],
          newStartPageToken: 'start-2',
        }),
    }
    const source = new GoogleDriveChangeSource(apiClient)

    assert.equal(await source.getStartCursor('shared-drive'), 'start-1')
    assert.deepEqual(await source.getChanges('start-1', 'shared-drive'), {
      changes: [{ fileId: 'file-1' }, { fileId: 'file-2', removed: true }],
      cursor: 'start-2',
    })
    assert.equal(apiClient.getStartPageToken.mock.calls[0][0], 'shared-drive')
    assert.equal(apiClient.listChangesPage.mock.calls[0][0], 'start-1')
    assert.equal(apiClient.listChangesPage.mock.calls[1][0], 'page-2')
  })

  test('rejects missing input and incomplete Drive cursor responses', async () => {
    const source = new GoogleDriveChangeSource({
      getStartPageToken: async () => ({}),
      listChangesPage: async () => ({ changes: [] }),
    })

    await assert.rejects(source.getStartCursor(), (error) => {
      assert.ok(error instanceof GoogleDriveApiError)
      assert.equal(error.code, 'internal')
      return true
    })
    await assert.rejects(source.getChanges(''), { code: 'invalid-request' })
    await assert.rejects(source.getChanges('cursor'), { code: 'internal' })
  })
})
