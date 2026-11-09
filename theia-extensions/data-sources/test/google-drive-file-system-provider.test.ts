// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'
import {
  FileSystemProviderCapabilities,
  FileChangeType,
  FileType,
} from '@theia/filesystem/lib/common/files'
import {
  GoogleDriveConflictResolution,
  GoogleDriveFileSystemProvider,
} from '../src/browser/google-drive-file-system-provider'
import { GoogleDriveConnectionStatusService } from '../src/browser/google-drive-connection-status-service'
import { GoogleDriveOAuthServer } from '../src/common/google-drive-oauth-protocol'
import { LoadMaskService } from 'rockit-loadmask/lib/browser/loadmask-service'

class ConflictTestProvider extends GoogleDriveFileSystemProvider {
  resolution: GoogleDriveConflictResolution = 'overwrite'
  readonly conflicts: string[] = []
  loadMaskVisibleDuringConflict?: boolean

  protected override async resolveConflict(conflict: {
    name: string
  }): Promise<GoogleDriveConflictResolution> {
    this.conflicts.push(conflict.name)
    this.loadMaskVisibleDuringConflict = this.loadMaskService?.state.visible
    return this.resolution
  }
}

describe('GoogleDriveFileSystemProvider', () => {
  test('bridges file reads, directory traversal, and writes to the Drive connection', async () => {
    const driveServer = {
      setClient: jest.fn(),
      startAuthorization: jest.fn(),
      waitForAuthorization: jest.fn(),
      cancelAuthorization: jest.fn(),
      disconnect: jest.fn(),
      getConnectionStatus: jest.fn(async () => ({ state: 'connected' })),
      listFolders: jest.fn(),
      getFolderWorkspaceUri: jest.fn(),
      stat: jest.fn(async () => ({
        name: 'Dataset',
        type: 'directory',
        size: 0,
        ctime: 1,
        mtime: 2,
      })),
      readDirectory: jest.fn(async () => [
        { name: 'nested', type: 'directory', size: 0, ctime: 1, mtime: 2 },
        { name: 'data.csv', type: 'file', size: 12, ctime: 1, mtime: 2 },
      ]),
      scanTree: jest.fn(),
      refreshTree: jest.fn(),
      readFile: jest.fn(async () => new Uint8Array([1, 2])),
      getRemoteChange: jest.fn(),
      createDirectory: jest.fn(async () => undefined),
      writeFile: jest.fn(async () => ({ status: 'written' as const })),
      rename: jest.fn(async () => undefined),
      delete: jest.fn(async () => undefined),
    } as unknown as jest.Mocked<GoogleDriveOAuthServer>
    const provider = new GoogleDriveFileSystemProvider()
    ;(provider as unknown as { driveServer: GoogleDriveOAuthServer }).driveServer =
      driveServer
    const connectionStatus = new GoogleDriveConnectionStatusService()
    ;(
      connectionStatus as unknown as { driveServer: GoogleDriveOAuthServer }
    ).driveServer = driveServer
    ;(
      provider as unknown as {
        connectionStatus: GoogleDriveConnectionStatusService
      }
    ).connectionStatus = connectionStatus
    const connectionStates: string[] = []
    connectionStatus.onDidChange((status) => connectionStates.push(status.state))
    const root = new URI('gdrive://drive/1AbC/Dataset')

    expect(provider.capabilities & FileSystemProviderCapabilities.FileReadWrite).not.toBe(
      0,
    )
    expect(provider.capabilities & FileSystemProviderCapabilities.Readonly).toBe(0)
    await expect(provider.stat(root)).resolves.toMatchObject({
      type: FileType.Directory,
      mtime: 2,
    })
    await expect(provider.readdir(root)).resolves.toEqual([
      ['nested', FileType.Directory],
      ['data.csv', FileType.File],
    ])
    await expect(provider.readFile(root.resolve('data.csv'))).resolves.toEqual(
      new Uint8Array([1, 2]),
    )
    await provider.mkdir(root.resolve('.rockit'))
    await provider.writeFile(
      root.resolve('ro-crate-metadata.json'),
      new Uint8Array([3]),
      { create: true, overwrite: true },
    )
    await provider.rename(root.resolve('data.csv'), root.resolve('renamed.csv'), {
      overwrite: false,
    })
    await provider.delete(root.resolve('obsolete.json'), {
      recursive: false,
      useTrash: false,
    })

    expect(driveServer.createDirectory).toHaveBeenCalledWith(
      'gdrive://drive/1AbC/Dataset/.rockit',
    )
    expect(driveServer.writeFile).toHaveBeenCalledWith(
      'gdrive://drive/1AbC/Dataset/ro-crate-metadata.json',
      new Uint8Array([3]),
      false,
    )
    expect(driveServer.rename).toHaveBeenCalledWith(
      'gdrive://drive/1AbC/Dataset/data.csv',
      'gdrive://drive/1AbC/Dataset/renamed.csv',
      false,
    )
    expect(driveServer.delete).toHaveBeenCalled()
    expect(connectionStates).toContain('saving')
    expect(connectionStates[connectionStates.length - 1]).toBe('connected')
  })

  test('emits immediate explorer changes after renaming or moving an item', async () => {
    const driveServer = {
      rename: jest.fn(async () => undefined),
    } as unknown as jest.Mocked<GoogleDriveOAuthServer>
    const connectionStatus = new GoogleDriveConnectionStatusService()
    ;(
      connectionStatus as unknown as { driveServer: GoogleDriveOAuthServer }
    ).driveServer = driveServer
    const provider = new GoogleDriveFileSystemProvider()
    ;(provider as unknown as { driveServer: GoogleDriveOAuthServer }).driveServer =
      driveServer
    ;(
      provider as unknown as {
        connectionStatus: GoogleDriveConnectionStatusService
      }
    ).connectionStatus = connectionStatus
    const changes: Array<{ resource: string; type: FileChangeType }> = []
    provider.onDidChangeFile((event) =>
      changes.push(
        ...event.map((change) => ({
          resource: change.resource.toString(),
          type: change.type,
        })),
      ),
    )
    const source = new URI('gdrive://drive/1AbC/Dataset/old/data.csv')
    const target = new URI('gdrive://drive/1AbC/Dataset/new/data.csv')

    await provider.rename(source, target, { overwrite: false })

    expect(driveServer.rename).toHaveBeenCalledWith(
      source.toString(),
      target.toString(),
      false,
    )
    expect(changes).toEqual([
      { resource: source.toString(), type: FileChangeType.DELETED },
      { resource: target.toString(), type: FileChangeType.ADDED },
    ])
    expect(connectionStatus.current).toEqual({ state: 'connected' })
  })

  test('asks before overwriting a remotely changed file and retries only when approved', async () => {
    const driveServer = {
      writeFile: jest
        .fn()
        .mockResolvedValueOnce({
          status: 'conflict',
          conflict: {
            name: 'ro-crate-metadata.json',
            modifiedTime: '2026-11-03T10:00:00Z',
          },
        })
        .mockResolvedValueOnce({ status: 'written' }),
    } as unknown as jest.Mocked<GoogleDriveOAuthServer>
    const connectionStatus = new GoogleDriveConnectionStatusService()
    ;(
      connectionStatus as unknown as { driveServer: GoogleDriveOAuthServer }
    ).driveServer = driveServer
    const provider = new ConflictTestProvider()
    const loadMasks = new LoadMaskService()
    const saveMask = loadMasks.show({ delay: 0, message: 'Uploading…' })
    ;(provider as unknown as { driveServer: GoogleDriveOAuthServer }).driveServer =
      driveServer
    ;(
      provider as unknown as {
        connectionStatus: GoogleDriveConnectionStatusService
      }
    ).connectionStatus = connectionStatus
    ;(provider as unknown as { loadMaskService: LoadMaskService }).loadMaskService =
      loadMasks
    const resource = new URI(
      'gdrive://drive/1AbC/Dataset/ro-crate-metadata.json',
    )

    await provider.writeFile(resource, new Uint8Array([1]), {
      create: true,
      overwrite: true,
    })

    expect(provider.conflicts).toEqual(['ro-crate-metadata.json'])
    expect(provider.loadMaskVisibleDuringConflict).toBe(false)
    expect(loadMasks.state.visible).toBe(true)
    expect(driveServer.writeFile).toHaveBeenNthCalledWith(
      1,
      resource.toString(),
      new Uint8Array([1]),
      false,
    )
    expect(driveServer.writeFile).toHaveBeenNthCalledWith(
      2,
      resource.toString(),
      new Uint8Array([1]),
      true,
    )
    saveMask.dispose()
    expect(loadMasks.state.visible).toBe(false)
  })

  test('loads an automatically merged RO-Crate without showing the overwrite dialog', async () => {
    const metadataJson = '{"@graph":[{"@id":"./","name":"Merged"}]}\n'
    const driveServer = {
      writeFile: jest.fn(async () => ({
        status: 'merged' as const,
        localChangeCount: 1,
        remoteChangeCount: 1,
        metadataJson,
      })),
    } as unknown as jest.Mocked<GoogleDriveOAuthServer>
    const connectionStatus = new GoogleDriveConnectionStatusService()
    ;(
      connectionStatus as unknown as { driveServer: GoogleDriveOAuthServer }
    ).driveServer = driveServer
    const reload = jest.fn(async () => undefined)
    const provider = new ConflictTestProvider()
    ;(provider as unknown as { driveServer: GoogleDriveOAuthServer }).driveServer =
      driveServer
    ;(
      provider as unknown as {
        connectionStatus: GoogleDriveConnectionStatusService
      }
    ).connectionStatus = connectionStatus
    ;(
      provider as unknown as {
        remoteReloadService: { reload: () => Promise<void> }
      }
    ).remoteReloadService = { reload }

    await expect(
      provider.writeFile(
        new URI('gdrive://drive/1AbC/Dataset/ro-crate-metadata.json'),
        new TextEncoder().encode('{"@graph":[]}'),
        { create: true, overwrite: true },
      ),
    ).rejects.toThrow('ROCKIT_GOOGLE_DRIVE_AUTO_MERGED')
    expect(reload).toHaveBeenCalledWith(metadataJson)
    expect(provider.conflicts).toEqual([])
    expect(driveServer.writeFile).toHaveBeenCalledTimes(1)
  })

  test('does not overwrite the remote file when the conflict warning is cancelled', async () => {
    const driveServer = {
      writeFile: jest.fn(async () => ({
        status: 'conflict' as const,
        conflict: { name: 'ro-crate-metadata.json' },
      })),
    } as unknown as jest.Mocked<GoogleDriveOAuthServer>
    const connectionStatus = new GoogleDriveConnectionStatusService()
    ;(
      connectionStatus as unknown as { driveServer: GoogleDriveOAuthServer }
    ).driveServer = driveServer
    const provider = new ConflictTestProvider()
    provider.resolution = 'cancel'
    ;(provider as unknown as { driveServer: GoogleDriveOAuthServer }).driveServer =
      driveServer
    ;(
      provider as unknown as {
        connectionStatus: GoogleDriveConnectionStatusService
      }
    ).connectionStatus = connectionStatus

    await expect(
      provider.writeFile(
        new URI('gdrive://drive/1AbC/Dataset/ro-crate-metadata.json'),
        new Uint8Array([1]),
        { create: true, overwrite: true },
      ),
    ).rejects.toThrow('Save cancelled')
    expect(driveServer.writeFile).toHaveBeenCalledTimes(1)
    expect(connectionStatus.current).toEqual({ state: 'connected' })
  })

  test('reloads the remote RO-Crate and does not overwrite it when selected', async () => {
    const driveServer = {
      writeFile: jest.fn(async () => ({
        status: 'conflict' as const,
        conflict: { name: 'ro-crate-metadata.json' },
      })),
    } as unknown as jest.Mocked<GoogleDriveOAuthServer>
    const connectionStatus = new GoogleDriveConnectionStatusService()
    ;(
      connectionStatus as unknown as { driveServer: GoogleDriveOAuthServer }
    ).driveServer = driveServer
    const revertToSavedRoCrate = jest.fn(async () => true)
    const provider = new ConflictTestProvider()
    provider.resolution = 'reload'
    ;(provider as unknown as { driveServer: GoogleDriveOAuthServer }).driveServer =
      driveServer
    ;(
      provider as unknown as {
        connectionStatus: GoogleDriveConnectionStatusService
      }
    ).connectionStatus = connectionStatus
    ;(
      provider as unknown as {
        remoteReloadService: { reload: () => Promise<void> }
      }
    ).remoteReloadService = {
      reload: async () => void (await revertToSavedRoCrate()),
    }

    await expect(
      provider.writeFile(
        new URI('gdrive://drive/1AbC/Dataset/ro-crate-metadata.json'),
        new Uint8Array([1]),
        { create: true, overwrite: true },
      ),
    ).rejects.toThrow('ROCKIT_GOOGLE_DRIVE_REMOTE_RELOADED')
    expect(revertToSavedRoCrate).toHaveBeenCalledTimes(1)
    expect(driveServer.writeFile).toHaveBeenCalledTimes(1)
  })

  test('tracks remote updates and renames by Drive identity', async () => {
    const driveServer = {
      refreshTree: jest
        .fn()
        .mockResolvedValueOnce({
          entries: [
            {
              id: 'data-id',
              path: 'data.csv',
              name: 'data.csv',
              type: 'file',
              size: 10,
              ctime: 1,
              mtime: 1,
              revision: 'version:1',
            },
            {
              id: 'renamed-id',
              path: 'old-name.txt',
              name: 'old-name.txt',
              type: 'file',
              size: 4,
              ctime: 1,
              mtime: 1,
              revision: 'version:1',
            },
          ],
        })
        .mockResolvedValueOnce({
          entries: [
            {
              id: 'data-id',
              path: 'data.csv',
              name: 'data.csv',
              type: 'file',
              size: 12,
              ctime: 1,
              mtime: 2,
              revision: 'version:2',
            },
            {
              id: 'renamed-id',
              path: 'new-name.txt',
              name: 'new-name.txt',
              type: 'file',
              size: 4,
              ctime: 1,
              mtime: 2,
              revision: 'version:2',
            },
          ],
        })
        .mockResolvedValueOnce({
          entries: [
            {
              id: 'data-id',
              path: 'data.csv',
              name: 'data.csv',
              type: 'file',
              size: 99,
              ctime: 1,
              mtime: 99,
              revision: 'version:2',
            },
            {
              id: 'renamed-id',
              path: 'new-name.txt',
              name: 'new-name.txt',
              type: 'file',
              size: 4,
              ctime: 1,
              mtime: 99,
              revision: 'version:2',
            },
          ],
        }),
    } as unknown as jest.Mocked<GoogleDriveOAuthServer>
    const provider = new GoogleDriveFileSystemProvider()
    ;(provider as unknown as { driveServer: GoogleDriveOAuthServer }).driveServer =
      driveServer
    const connectionStatus = new GoogleDriveConnectionStatusService()
    ;(
      connectionStatus as unknown as { driveServer: GoogleDriveOAuthServer }
    ).driveServer = driveServer
    ;(
      provider as unknown as {
        connectionStatus: GoogleDriveConnectionStatusService
      }
    ).connectionStatus = connectionStatus
    const changes: Array<{ resource: string; type: FileChangeType }> = []
    const treeChanges: Array<{
      type: string
      id: string
      path: string
      oldPath?: string
      revisionChanged?: boolean
    }> = []
    provider.onDidChangeFile((event) =>
      changes.push(
        ...event.map((change) => ({
          resource: change.resource.toString(),
          type: change.type,
        })),
      ),
    )
    provider.onDidChangeTree((event) => treeChanges.push(...event))
    const workspace = new URI('gdrive://drive/1AbC/Dataset')

    await provider.refreshWorkspace(workspace)
    expect(changes).toEqual([])
    await provider.refreshWorkspace(workspace)

    expect(changes).toEqual(
      expect.arrayContaining([
        {
          resource: 'gdrive://drive/1AbC/Dataset/data.csv',
          type: FileChangeType.UPDATED,
        },
        {
          resource: 'gdrive://drive/1AbC/Dataset/old-name.txt',
          type: FileChangeType.DELETED,
        },
        {
          resource: 'gdrive://drive/1AbC/Dataset/new-name.txt',
          type: FileChangeType.ADDED,
        },
      ]),
    )
    expect(treeChanges).toEqual([
      {
        type: 'updated',
        id: 'data-id',
        path: 'data.csv',
        entryType: 'file',
        revision: 'version:2',
      },
      {
        type: 'moved',
        id: 'renamed-id',
        oldPath: 'old-name.txt',
        path: 'new-name.txt',
        entryType: 'file',
        revision: 'version:2',
        revisionChanged: true,
      },
    ])

    const fileChangeCount = changes.length
    const treeChangeCount = treeChanges.length
    await provider.refreshWorkspace(workspace)
    expect(changes).toHaveLength(fileChangeCount)
    expect(treeChanges).toHaveLength(treeChangeCount)
  })

  test('routes remote metadata updates through the Drive review without a generic file prompt', async () => {
    const entry = (revision: string) => ({
      id: 'metadata-id',
      path: 'ro-crate-metadata.json',
      name: 'ro-crate-metadata.json',
      type: 'file' as const,
      size: 100,
      ctime: 1,
      mtime: Number(revision.slice(-1)),
      revision,
    })
    const driveServer = {
      refreshTree: jest
        .fn()
        .mockResolvedValueOnce({ entries: [entry('version:1')] })
        .mockResolvedValueOnce({ entries: [entry('version:2')] }),
    } as unknown as jest.Mocked<GoogleDriveOAuthServer>
    const provider = new GoogleDriveFileSystemProvider()
    ;(provider as unknown as { driveServer: GoogleDriveOAuthServer }).driveServer =
      driveServer
    const connectionStatus = new GoogleDriveConnectionStatusService()
    ;(
      connectionStatus as unknown as { driveServer: GoogleDriveOAuthServer }
    ).driveServer = driveServer
    ;(
      provider as unknown as {
        connectionStatus: GoogleDriveConnectionStatusService
      }
    ).connectionStatus = connectionStatus
    const fileChanges: FileChangeType[] = []
    const treeChanges: string[] = []
    provider.onDidChangeFile((changes) =>
      fileChanges.push(...changes.map((change) => change.type)),
    )
    provider.onDidChangeTree((changes) =>
      treeChanges.push(...changes.map((change) => change.type)),
    )
    const workspace = new URI('gdrive://drive/1AbC/Dataset')

    await provider.refreshWorkspace(workspace)
    await provider.refreshWorkspace(workspace)

    expect(fileChanges).toEqual([])
    expect(treeChanges).toEqual(['updated'])
  })
})
