// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { GoogleDriveApiError } = require('./google-drive-api-client')

/**
 * Owns Drive change-cursor traversal without deciding which mounted roots or
 * changes are relevant. Root filtering and persistence arrive in B10.
 */
class GoogleDriveChangeSource {
  constructor(apiClient) {
    this.apiClient = apiClient
  }

  async getStartCursor(driveId) {
    const result = await this.apiClient.getStartPageToken(driveId)
    if (typeof result?.startPageToken !== 'string' || !result.startPageToken) {
      throw new GoogleDriveApiError(
        'internal',
        'Google Drive did not return a change tracking token.',
        { retryable: false },
      )
    }
    return result.startPageToken
  }

  async getChanges(cursor, driveId) {
    if (typeof cursor !== 'string' || !cursor) {
      throw new GoogleDriveApiError(
        'invalid-request',
        'A Google Drive change cursor is required.',
        { retryable: false },
      )
    }
    const changes = []
    let pageToken = cursor
    while (true) {
      const page = await this.apiClient.listChangesPage(pageToken, driveId)
      changes.push(...(page.changes ?? []))
      if (page.nextPageToken) {
        pageToken = page.nextPageToken
        continue
      }
      if (!page.newStartPageToken) {
        throw new GoogleDriveApiError(
          'internal',
          'Google Drive did not return the next change tracking token.',
          { retryable: false },
        )
      }
      return { changes, cursor: page.newStartPageToken }
    }
  }
}

module.exports = { GoogleDriveChangeSource }
