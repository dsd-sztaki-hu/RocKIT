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
  test('recognizes saved workspaces and folders inside a detected mount', async () => {
    const contribution = new GoogleDriveFolderContribution() as any
    const saved = URI.fromFilePath('/custom/Drive/Dataset')
    contribution.storageService = { getData: jest.fn(async () => [
      { uri: saved.toString(), use: 'workspace' },
    ]) }
    contribution.driveDesktop = {
      findMountedFolders: jest.fn(async () => ['/mounted/Drive']),
    }

    await expect(contribution.isGoogleDriveWorkspace(saved)).resolves.toBe(true)
    await expect(contribution.isGoogleDriveWorkspace(
      URI.fromFilePath('/mounted/Drive/OtherDataset'),
    )).resolves.toBe(true)
    await expect(contribution.isGoogleDriveWorkspace(
      URI.fromFilePath('/ordinary/Dataset'),
    )).resolves.toBe(false)
  })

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
      findMountedFolders: jest.fn(async () => []),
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

  test('adds a mounted file as a data source while keeping workspace selection folder-only', async () => {
    const uri = URI.fromFilePath('/Users/example/My Drive/data.csv')
    const contribution = new GoogleDriveFolderContribution() as any
    const showOpenDialog = jest.fn(async () => uri)
    const executeCommand = jest.fn(async () => undefined)
    contribution.driveDesktop = {
      detectInstallation: jest.fn(async () => 'installed'),
      findMountedFolders: jest.fn(async () => []),
    }
    contribution.fileDialogService = { showOpenDialog }
    contribution.fileService = {
      resolve: jest.fn(async () => ({ isDirectory: false })),
      watch: jest.fn(() => ({ dispose: jest.fn() })),
    }
    contribution.commandService = { executeCommand }
    contribution.messageService = { info: jest.fn(), error: jest.fn(async () => undefined) }
    contribution.storageService = { setData: jest.fn(async () => undefined) }

    await expect(contribution.connect({ use: 'data-source' })).resolves.toEqual(uri)
    expect(showOpenDialog).toHaveBeenCalledWith(
      expect.objectContaining({ canSelectFiles: true, canSelectFolders: true }),
      undefined,
    )
    expect(executeCommand).toHaveBeenCalledWith(AddLocalDataSourceCommand.id, uri)

    await expect(contribution.connect({ use: 'workspace' })).resolves.toBeUndefined()
    expect(showOpenDialog).toHaveBeenLastCalledWith(
      expect.objectContaining({ canSelectFiles: false, canSelectFolders: true }),
      undefined,
    )
    expect(contribution.messageService.error).toHaveBeenCalledWith(
      expect.stringContaining('not a local folder'), 'Try again',
    )
  })

  test('offers mounted-folder guidance and retry after picker cancellation', async () => {
    const contribution = new GoogleDriveFolderContribution() as any
    contribution.driveDesktop = {
      detectInstallation: jest.fn(async () => 'installed'),
      findMountedFolders: jest.fn(async () => []),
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
    contribution.driveDesktop = {
      detectInstallation: jest.fn(async () => 'installed'),
      findMountedFolders: jest.fn(async () => []),
    }
    contribution.fileDialogService = { showOpenDialog: jest.fn(async () => uri) }
    contribution.fileService = { resolve: jest.fn(async () => ({ isDirectory: true })) }
    contribution.workspaceService = { open: jest.fn() }
    contribution.storageService = { setData: jest.fn() }

    await expect(contribution.connect({ use: 'workspace', selectOnly: true }))
      .resolves.toBe(uri)
    expect(contribution.workspaceService.open).not.toHaveBeenCalled()
    expect(contribution.storageService.setData).not.toHaveBeenCalled()
  })

  test('starts the folder picker inside a detected mounted Drive folder', async () => {
    const mountedPath = '/Users/example/Library/CloudStorage/GoogleDrive-account/My Drive'
    const mountedUri = URI.fromFilePath(mountedPath)
    const datasetUri = URI.fromFilePath(`${mountedPath}/Dataset`)
    const mountedStat = { resource: mountedUri, isDirectory: true }
    const showOpenDialog = jest.fn(async () => datasetUri)
    const contribution = new GoogleDriveFolderContribution() as any
    contribution.driveDesktop = {
      detectInstallation: jest.fn(async () => 'installed'),
      findMountedFolders: jest.fn(async () => [mountedPath]),
    }
    contribution.fileService = {
      resolve: jest.fn(async (uri: URI) => uri.isEqual(mountedUri)
        ? mountedStat
        : { resource: uri, isDirectory: true }),
    }
    contribution.fileDialogService = { showOpenDialog }

    await expect(contribution.connect({ use: 'workspace', selectOnly: true }))
      .resolves.toEqual(datasetUri)
    expect(showOpenDialog).toHaveBeenCalledWith(
      expect.objectContaining({ canSelectFolders: true }),
      mountedStat,
    )
  })
})
