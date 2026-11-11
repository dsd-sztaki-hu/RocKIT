/** @jest-environment jsdom */

// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { CommonMenus } from '@theia/core/lib/browser'
import URI from '@theia/core/lib/common/uri'
import { DataSourceService, DataSourceTypeRegistry } from 'data-sources/lib/browser'
import {
  GoogleDriveAuthorizationSession,
  GoogleDriveAuthService,
} from '../src/browser/google-drive-auth-service'
import {
  AddGoogleDriveDataSourceCommand,
  DisconnectGoogleDriveCommand,
  GoogleDriveDataSourceContribution,
  OpenGoogleDriveFolderCommand,
  SwitchGoogleDriveAccountCommand,
} from '../src/browser/google-drive-data-source-contribution'
import { GoogleDriveFolder } from '../src/common/google-drive-oauth-protocol'

interface TestableContribution {
  googleDriveAuthService: Pick<
    GoogleDriveAuthService,
    'connect' | 'cancelAuthorization' | 'getFolderWorkspaceUri'
  >
  dataSourceService: Pick<DataSourceService, 'add'>
  dataSourceTypeRegistry: DataSourceTypeRegistry
  messageService: { info: jest.Mock; error: jest.Mock }
  pickGoogleDriveFolder: jest.Mock<Promise<GoogleDriveFolder | undefined>, [string]>
  registerGoogleDriveSourceType(): void
  addGoogleDriveDataSource(): Promise<void>
}

const createContribution = (): {
  contribution: TestableContribution
  authorization: GoogleDriveAuthorizationSession
  sourceUri: URI
} => {
  const contribution =
    new GoogleDriveDataSourceContribution() as unknown as TestableContribution
  const authorization = { requestId: 'request-id' }
  const sourceUri = new URI('gdrive://drive/folder-id/Research%20data')
  contribution.googleDriveAuthService = {
    connect: jest.fn(async () => authorization),
    cancelAuthorization: jest.fn(async () => undefined),
    getFolderWorkspaceUri: jest.fn(async () => sourceUri),
  }
  contribution.dataSourceService = { add: jest.fn(async () => undefined) }
  contribution.dataSourceTypeRegistry = new DataSourceTypeRegistry()
  contribution.messageService = { info: jest.fn(), error: jest.fn() }
  contribution.pickGoogleDriveFolder = jest.fn(async (_purpose: string) => ({
    id: 'folder-id',
    name: 'Research data',
  }))
  return { contribution, authorization, sourceUri }
}

describe('GoogleDriveDataSourceContribution', () => {
  test('preserves the existing command IDs', () => {
    expect(OpenGoogleDriveFolderCommand.id).toBe('data-sources.open.google-drive-folder')
    expect(AddGoogleDriveDataSourceCommand.id).toBe(
      'data-sources.add.google-drive-folder',
    )
    expect(SwitchGoogleDriveAccountCommand.id).toBe(
      'data-sources.google-drive.switch-account',
    )
    expect(DisconnectGoogleDriveCommand.id).toBe('data-sources.google-drive.disconnect')
  })

  test('preserves the existing File menu locations and ordering', () => {
    const contribution = new GoogleDriveDataSourceContribution()
    const menus = {
      registerMenuAction: jest.fn(),
      registerSubmenu: jest.fn(),
    }

    contribution.registerMenus(menus as never)

    const driveMenu = [...CommonMenus.FILE, '7_google_drive']
    expect(menus.registerSubmenu).toHaveBeenCalledWith(driveMenu, 'Google Drive', {
      sortString: '7.6',
    })
    expect(menus.registerMenuAction).toHaveBeenCalledWith(
      CommonMenus.FILE_OPEN,
      expect.objectContaining({
        commandId: OpenGoogleDriveFolderCommand.id,
        order: 'a03',
      }),
    )
    expect(menus.registerMenuAction).toHaveBeenCalledWith(
      driveMenu,
      expect.objectContaining({
        commandId: AddGoogleDriveDataSourceCommand.id,
        order: '0',
      }),
    )
    expect(menus.registerMenuAction).toHaveBeenCalledWith(
      driveMenu,
      expect.objectContaining({
        commandId: SwitchGoogleDriveAccountCommand.id,
        order: '1',
      }),
    )
    expect(menus.registerMenuAction).toHaveBeenCalledWith(
      driveMenu,
      expect.objectContaining({
        commandId: DisconnectGoogleDriveCommand.id,
        order: '2',
      }),
    )
  })

  test('registers Google Drive with the generic source picker', () => {
    const { contribution } = createContribution()

    contribution.registerGoogleDriveSourceType()

    expect(contribution.dataSourceTypeRegistry.getAll().map(({ id }) => id)).toEqual([
      'google-drive',
    ])
  })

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
