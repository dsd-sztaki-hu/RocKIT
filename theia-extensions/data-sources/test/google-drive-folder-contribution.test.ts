/** @jest-environment jsdom */

// ******************************************************************************************
// Copyright (C) 2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'
import { AddDataSourceMenu, AddLocalDataSourceCommand } from '../src/browser/data-sources-contribution'
import {
  AddGoogleDriveFolderDataSourceCommand,
  GoogleDriveFolderContribution,
  OpenGoogleDriveFolderCommand,
} from '../src/electron-browser/google-drive-folder-contribution'

describe('Electron Google Drive folder flow', () => {
  test('uses the same File submenus as browser providers and selects the requested purpose', async () => {
    const contribution = new GoogleDriveFolderContribution() as any
    const registerMenuAction = jest.fn()
    const handlers = new Map<string, { execute: () => Promise<unknown> }>()
    contribution.connect = jest.fn(async () => undefined)

    contribution.registerMenus({ registerMenuAction })
    expect(registerMenuAction.mock.calls).toEqual([
      [
        ['rockit.remoteStorage.openFromRemote'],
        { commandId: OpenGoogleDriveFolderCommand.id, order: '10' },
      ],
      [
        AddDataSourceMenu,
        { commandId: AddGoogleDriveFolderDataSourceCommand.id, order: '10' },
      ],
    ])

    contribution.registerCommands({
      registerCommand: (command: { id: string }, handler: { execute: () => Promise<unknown> }) => {
        handlers.set(command.id, handler)
      },
    })
    await handlers.get(OpenGoogleDriveFolderCommand.id)?.execute()
    await handlers.get(AddGoogleDriveFolderDataSourceCommand.id)?.execute()
    expect(contribution.connect.mock.calls).toEqual([
      [{ use: 'workspace' }],
      [{ use: 'data-source' }],
    ])
  })

  test('opens official install help when Drive is absent, then adds a local folder', async () => {
    const uri = new URI('file:///Users/example/My%20Drive/Dataset')
    const openInstallHelp = jest.fn(async () => undefined)
    const executeCommand = jest.fn(async () => undefined)
    const showOpenDialog = jest.fn(async () => uri)
    const contribution = new GoogleDriveFolderContribution() as any
    contribution.driveDesktop = {
      detectInstallation: jest.fn(async () => 'absent'),
    }
    contribution.messageService = {
      info: jest.fn()
        .mockResolvedValueOnce('Choose folder')
        .mockResolvedValueOnce('Add as data source')
        .mockResolvedValue(undefined),
      error: jest.fn(),
    }
    contribution.fileDialogService = { showOpenDialog }
    contribution.fileService = {
      resolve: jest.fn(async () => ({ isDirectory: true })),
      watch: jest.fn(() => ({ dispose: jest.fn() })),
    }
    contribution.commandService = { executeCommand }
    contribution.storageService = { setData: jest.fn(async () => undefined) }
    contribution.openInstallHelp = openInstallHelp

    await contribution.connect()

    expect(openInstallHelp).toHaveBeenCalledTimes(1)
    expect(showOpenDialog).toHaveBeenCalledTimes(1)
    expect(executeCommand).toHaveBeenCalledWith(AddLocalDataSourceCommand.id, uri)
    expect(contribution.storageService.setData).toHaveBeenCalledWith(
      'rockit:desktop-drive-folders',
      [{ uri: uri.toString(), use: 'data-source' }],
    )
  })

  test('offers mounted-folder guidance and retry after picker cancellation', async () => {
    const contribution = new GoogleDriveFolderContribution() as any
    contribution.driveDesktop = {
      detectInstallation: jest.fn(async () => 'installed'),
    }
    contribution.messageService = {
      info: jest.fn()
        .mockResolvedValueOnce('Open as workspace')
        .mockResolvedValueOnce(undefined),
    }
    contribution.fileDialogService = {
      showOpenDialog: jest.fn(async () => undefined),
    }

    await contribution.connect()

    expect(contribution.messageService.info).toHaveBeenCalledWith(
      expect.stringContaining('launch Google Drive for desktop'),
      'Try again',
      'Get Drive for desktop',
    )
  })

  test('returns a selected folder for migration without opening it', async () => {
    const uri = new URI('file:///Users/example/My%20Drive/Dataset')
    const contribution = new GoogleDriveFolderContribution() as any
    contribution.driveDesktop = { detectInstallation: jest.fn(async () => 'installed') }
    contribution.fileDialogService = { showOpenDialog: jest.fn(async () => uri) }
    contribution.fileService = { resolve: jest.fn(async () => ({ isDirectory: true })) }
    contribution.workspaceService = { open: jest.fn() }
    contribution.storageService = { setData: jest.fn() }

    await expect(contribution.connect({ use: 'workspace', selectOnly: true }))
      .resolves.toBe(uri)
    expect(contribution.workspaceService.open).not.toHaveBeenCalled()
    expect(contribution.storageService.setData).not.toHaveBeenCalled()
  })
})
