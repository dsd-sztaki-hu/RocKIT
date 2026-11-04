/** @jest-environment jsdom */

// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'
import { DataSourcesContribution } from '../src/browser/data-sources-contribution'
import { DataSourceService } from '../src/browser/data-source-service'
import {
  GoogleDriveAuthService,
  GoogleDriveAuthorizationSession,
} from '../src/browser/google-drive-auth-service'
import { GoogleDriveFolder } from '../src/common/google-drive-oauth-protocol'

interface TestableContribution {
  googleDriveAuthService: Pick<
    GoogleDriveAuthService,
    'connect' | 'cancelAuthorization' | 'getFolderWorkspaceUri'
  >
  dataSourceService: Pick<DataSourceService, 'add'>
  messageService: { info: jest.Mock; error: jest.Mock }
  pickGoogleDriveFolder: jest.Mock<Promise<GoogleDriveFolder | undefined>, [string]>
  addGoogleDriveDataSource(): Promise<void>
}

const createContribution = (): {
  contribution: TestableContribution
  authorization: GoogleDriveAuthorizationSession
  sourceUri: URI
} => {
  const contribution = new DataSourcesContribution() as unknown as TestableContribution
  const authorization = { requestId: 'request-id' }
  const sourceUri = new URI('gdrive://drive/folder-id/Research%20data')
  contribution.googleDriveAuthService = {
    connect: jest.fn(async () => authorization),
    cancelAuthorization: jest.fn(async () => undefined),
    getFolderWorkspaceUri: jest.fn(async () => sourceUri),
  }
  contribution.dataSourceService = { add: jest.fn(async () => undefined) }
  contribution.messageService = { info: jest.fn(), error: jest.fn() }
  contribution.pickGoogleDriveFolder = jest.fn(async (_purpose: string) => ({
    id: 'folder-id',
    name: 'Research data',
  }))
  return { contribution, authorization, sourceUri }
}

describe('DataSourcesContribution Google Drive sources', () => {
  test('registers a selected Drive folder without switching workspaces', async () => {
    const { contribution, sourceUri } = createContribution()

    await contribution.addGoogleDriveDataSource()

    expect(contribution.googleDriveAuthService.connect).toHaveBeenCalledTimes(1)
    expect(contribution.pickGoogleDriveFolder).toHaveBeenCalledWith('data-source')
    expect(contribution.dataSourceService.add).toHaveBeenCalledWith(sourceUri)
    expect(contribution.messageService.info).toHaveBeenCalledWith(
      'Added Google Drive data source: Research data',
    )
    expect(contribution.messageService.error).not.toHaveBeenCalled()
  })

  test('cancels a newly authorized session when folder selection is dismissed', async () => {
    const { contribution, authorization } = createContribution()
    contribution.pickGoogleDriveFolder.mockResolvedValue(undefined)

    await contribution.addGoogleDriveDataSource()

    expect(contribution.googleDriveAuthService.cancelAuthorization).toHaveBeenCalledWith(
      authorization,
    )
    expect(contribution.dataSourceService.add).not.toHaveBeenCalled()
  })
})
