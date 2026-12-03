/** @jest-environment jsdom */
/** @jest-environment-options {"url": "http://localhost:3000/"} */

// ******************************************************************************************
// Copyright (C) 2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'
import {
  ConnectGoogleDriveFolderCommand,
  RecordGoogleDriveFolderCommand,
} from 'data-sources/lib/electron-browser/google-drive-folder-contribution'
import { LegacyDriveMigrationContribution } from '../src/electron-browser/legacy-drive-migration-contribution'

const oldSource = new URI('gdrive://drive/root-1/Dataset')
const localSource = new URI('file:///Users/example/My%20Drive/Dataset')

function createContribution() {
  const sources: URI[] = [oldSource]
  const contribution = new LegacyDriveMigrationContribution() as any
  contribution.dataSources = {
    ready: Promise.resolve(),
    getAll: jest.fn(() => sources),
    add: jest.fn(async (uri: URI) => { sources.push(uri) }),
    remove: jest.fn(async (uri: URI) => {
      sources.splice(sources.findIndex((value) => value.toString() === uri.toString()), 1)
    }),
  }
  contribution.workspaceService = {
    roots: Promise.resolve([]),
    tryGetRoots: jest.fn(() => []),
    isSafeToReload: jest.fn(async () => true),
    open: jest.fn(),
  }
  contribution.workspaceServer = { getRecentWorkspaces: jest.fn(async () => []) }
  contribution.validateCrate = jest.fn(async () => true)
  contribution.appState = { dirty: false, roCrate: undefined, isRoCrateDirty: jest.fn(() => false) }
  contribution.commands = {
    executeCommand: jest.fn(async (id: string) =>
      id === ConnectGoogleDriveFolderCommand.id ? localSource : undefined),
  }
  contribution.messages = {
    info: jest.fn(async (_message: string, choice?: string) => choice),
    warn: jest.fn(async () => undefined),
    error: jest.fn(),
  }
  contribution.credentials = { deletePassword: jest.fn(async () => true) }
  contribution.pluginServer = {
    getStorageValue: jest.fn(async () => ({
      'rockit.googleDrive.connectionMetadata': { accountId: 'legacy-account' },
      'rockit.googleDrive.changeMonitor': { cursor: 'old-cursor' },
      unrelated: 'keep',
    })),
    setStorageValue: jest.fn(async () => true),
  }
  return contribution
}

describe('Electron legacy Google Drive migration', () => {
  beforeEach(() => {
    window.localStorage.clear()
    window.location.hash = ''
  })

  test('replaces a data source only after the user selects and confirms a local folder', async () => {
    const contribution = createContribution()

    await contribution.migrateDataSource(oldSource)

    expect(contribution.commands.executeCommand).toHaveBeenCalledWith(
      ConnectGoogleDriveFolderCommand.id,
      { use: 'data-source', selectOnly: true },
    )
    expect(contribution.dataSources.add).toHaveBeenCalledWith(localSource)
    expect(contribution.commands.executeCommand).toHaveBeenCalledWith(
      RecordGoogleDriveFolderCommand.id, localSource, 'data-source',
    )
    expect(contribution.dataSources.remove).toHaveBeenCalledWith(oldSource)
    expect(contribution.credentials.deletePassword).toHaveBeenCalledWith(
      'localhost-sztaki-dsd.google-drive-storage-provider',
      'rockit.googleDrive.oauthTokens',
    )
    expect(contribution.pluginServer.setStorageValue).toHaveBeenCalledWith(
      'sztaki-dsd.google-drive-storage-provider',
      { unrelated: 'keep' },
      undefined,
    )
    expect(JSON.parse(window.localStorage.getItem('rockit:legacy-drive-migrations') ?? '[]'))
      .toEqual([expect.objectContaining({
        from: oldSource.toString(), to: localSource.toString(), use: 'data-source',
      })])
  })

  test('keeps the old data source when the selected crate is unreadable', async () => {
    const contribution = createContribution()
    contribution.validateCrate.mockResolvedValue(false)

    await contribution.migrateDataSource(oldSource)

    expect(contribution.dataSources.add).not.toHaveBeenCalled()
    expect(contribution.dataSources.remove).not.toHaveBeenCalled()
    expect(contribution.credentials.deletePassword).not.toHaveBeenCalled()
  })

  test('discovers a recent old workspace and retains credentials while it awaits migration', async () => {
    const contribution = createContribution()
    contribution.workspaceServer.getRecentWorkspaces.mockResolvedValue([oldSource.toString()])
    contribution.dataSources.getAll = jest.fn(() => [])

    await contribution.loadRecentLegacyWorkspaces()
    await contribution.cleanupIfMigrationComplete()

    expect(contribution.hasLegacyLocation()).toBe(true)
    expect(contribution.credentials.deletePassword).not.toHaveBeenCalled()
  })

  test('retries metadata cleanup when plugin storage refuses the update', async () => {
    const contribution = createContribution()
    contribution.dataSources.getAll = jest.fn(() => [])
    contribution.pluginServer.setStorageValue.mockResolvedValue(false)

    await contribution.cleanupIfMigrationComplete()

    expect(window.localStorage.getItem('rockit:legacy-drive-credential-cleanup')).toBe('1')
    expect(contribution.messages.warn).toHaveBeenCalled()
  })

  test('keeps an old workspace when there are unsaved RO-Crate edits', async () => {
    const contribution = createContribution()
    contribution.appState.dirty = true

    await contribution.migrateWorkspace(oldSource)

    expect(contribution.workspaceService.open).not.toHaveBeenCalled()
    expect(contribution.commands.executeCommand).not.toHaveBeenCalled()
    expect(contribution.credentials.deletePassword).not.toHaveBeenCalled()
  })

  test('finishes a workspace migration only after the selected crate opens', async () => {
    const contribution = createContribution()
    contribution.dataSources.getAll = jest.fn(() => [])
    contribution.workspaceService.tryGetRoots = jest.fn(() => [{ resource: localSource }])
    contribution.validateCrate = jest.fn(async () => true)
    window.localStorage.setItem('rockit:legacy-drive-workspace-migration', JSON.stringify({
      from: oldSource.toString(), to: localSource.toString(),
    }))

    await contribution.finishPendingWorkspaceMigration()

    expect(contribution.validateCrate).toHaveBeenCalledWith(localSource)
    expect(contribution.credentials.deletePassword).toHaveBeenCalledTimes(1)
    expect(window.localStorage.getItem('rockit:legacy-drive-workspace-migration')).toBeNull()
  })
})
