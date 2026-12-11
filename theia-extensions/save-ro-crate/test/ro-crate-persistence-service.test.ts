// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'
import { AppStateService } from 'app-state/lib/browser/state/app-state-service'
import {
  REMOTE_STORAGE_SAVE_MERGED_MARKER,
  REMOTE_STORAGE_SAVE_RELOADED_MARKER,
  remoteStorageWriteInterruption,
} from 'remote-storage/lib/browser/remote-storage-save-api'
import { writeJsonObjectFile, writeUtf8TextFile } from 'rockit-common/lib/browser'
import { RoCratePersistenceService } from '../src/browser/ro-crate-persistence-service'

jest.mock('@theia/filesystem/lib/browser/file-service', () => ({
  FileService: class FileService {},
}))
jest.mock('rockit-loadmask/lib/browser/loadmask-service', () => ({
  LoadMaskService: class LoadMaskService {},
}))
jest.mock('rockit-common/lib/browser', () => ({
  ...jest.requireActual('rockit-common/lib/browser/ro-crate-file-write'),
  RoCrateHtmlGenerator: class RoCrateHtmlGenerator {},
  writeJsonObjectFile: jest.fn(),
  writeUtf8TextFile: jest.fn(),
}))

const base = {
  '@graph': [{ '@id': './', name: 'Original', description: 'Original' }],
}
const local = {
  '@graph': [{ '@id': './', name: 'Local name', description: 'Original' }],
}
const merged = {
  '@graph': [{ '@id': './', name: 'Local name', description: 'Remote description' }],
}
const remote = {
  '@graph': [{ '@id': './', name: 'Original', description: 'Newer remote description' }],
}

const remoteSaveCoordinator = {
  handles: (resource: URI) => resource.scheme === 'remote',
  target: () => ({ providerId: 'test-storage', providerLabel: 'Test Storage' }),
  prepareSave: async (resource: URI, content: string) => ({
    providerId: 'test-storage',
    providerLabel: 'Test Storage',
    resource: resource.toString(),
    content,
    transport: 'filesystem' as const,
  }),
  writePrepared: jest.fn(),
  completeSave: async (_resource: URI, result: { status: string; error?: unknown }) => {
    if (result.status === 'written') {
      return { status: 'written' as const }
    }
    const interruption = remoteStorageWriteInterruption(result.error)
    return interruption
      ? { status: interruption }
      : { status: 'failed' as const, error: result.error }
  },
}

const createPersistence = (
  state: AppStateService,
  generate: jest.Mock,
  dispose: jest.Mock,
  coordinator: object = remoteSaveCoordinator,
): RoCratePersistenceService => {
  const persistence = new RoCratePersistenceService()
  const dependencies = persistence as unknown as Record<string, unknown>
  dependencies.fileService = {}
  dependencies.htmlGenerator = { generate }
  dependencies.loadMaskService = {
    show: () => ({ update: jest.fn(), dispose }),
  }
  dependencies.appStateService = state
  dependencies.remoteSaveCoordinator = coordinator
  return persistence
}

describe('RoCratePersistenceService', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(writeJsonObjectFile as jest.Mock).mockResolvedValue(undefined)
    ;(writeUtf8TextFile as jest.Mock).mockResolvedValue(undefined)
  })

  test('persists a local crate and marks the saved snapshot clean', async () => {
    const state = new AppStateService()
    state.roCrate = local
    state.dirty = true
    const generate = jest.fn((crate: unknown) => JSON.stringify(crate))
    const persistence = createPersistence(state, generate, jest.fn())
    const root = new URI('file:///Users/example/Dataset')

    await expect(persistence.write(root, local)).resolves.toEqual({
      previewLimited: false,
    })

    expect(writeJsonObjectFile).toHaveBeenCalledWith(
      {},
      root.resolve('ro-crate-metadata.json'),
      local,
      expect.any(Function),
      undefined,
    )
    expect(writeUtf8TextFile).toHaveBeenCalledWith(
      {},
      root.resolve('ro-crate-preview.html'),
      JSON.stringify(local),
    )
    expect(state.isRoCrateDirty(state.roCrate)).toBe(false)
    expect(state.dirty).toBe(false)
  })

  test('saves large crates with a limited preview without rendering the full graph', async () => {
    const state = new AppStateService()
    const crate = {
      '@graph': Array.from({ length: 5_001 }, (_, index) => ({ '@id': `#${index}` })),
    }
    state.roCrate = crate
    state.dirty = true
    const generate = jest.fn()
    const dispose = jest.fn()
    const persistence = createPersistence(state, generate, dispose)
    jest.spyOn(persistence as any, 'waitForLoadMaskPaint').mockResolvedValue(undefined)
    const root = new URI('file:///Users/example/Dataset')

    await expect(persistence.write(root, crate)).resolves.toEqual({ previewLimited: true })

    expect(writeJsonObjectFile).toHaveBeenCalledWith(
      {}, root.resolve('ro-crate-metadata.json'), crate, expect.any(Function), undefined,
    )
    expect(writeUtf8TextFile).toHaveBeenCalledWith(
      {}, root.resolve('ro-crate-preview.html'), expect.stringContaining('too large'),
    )
    expect(generate).not.toHaveBeenCalled()
    expect(state.isRoCrateDirty(state.roCrate)).toBe(false)
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  test('checks a mounted Drive file before writing and keeps the crate dirty on rejection', async () => {
    const state = new AppStateService()
    state.roCrate = local
    state.dirty = true
    const persistence = createPersistence(state, jest.fn(), jest.fn()) as any
    persistence.desktopSaveGuard = {
      prepareWrite: jest.fn().mockRejectedValue(new Error('changed in Drive')),
      completeWrite: jest.fn(),
    }

    await expect(persistence.write(new URI('file:///Drive/Dataset'), local))
      .rejects.toThrow('changed in Drive')
    expect(writeJsonObjectFile).not.toHaveBeenCalled()
    expect(state.dirty).toBe(true)
  })

  test('passes the mounted file version to the write and verifies its result', async () => {
    const state = new AppStateService()
    state.roCrate = local
    state.dirty = true
    const persistence = createPersistence(state, jest.fn(() => 'preview'), jest.fn()) as any
    const options = { mtime: 12, etag: 'etag-12' }
    persistence.desktopSaveGuard = {
      prepareWrite: jest.fn().mockResolvedValue({ options }),
      completeWrite: jest.fn().mockResolvedValue(undefined),
    }
    const root = new URI('file:///Drive/Dataset')

    await persistence.write(root, local)

    expect(writeJsonObjectFile).toHaveBeenCalledWith(
      {}, root.resolve('ro-crate-metadata.json'), local, expect.any(Function), options,
    )
    expect(persistence.desktopSaveGuard.completeWrite).toHaveBeenCalledWith(
      root.resolve('ro-crate-metadata.json'), local,
    )
  })

  test('saves files selected during the mounted-folder preflight in the same crate', async () => {
    const state = new AppStateService()
    state.roCrate = local
    state.dirty = true
    const withNewFile = {
      '@graph': [...local['@graph'], { '@id': 'new.csv', '@type': 'File' }],
    }
    const persistence = createPersistence(state, jest.fn(() => 'preview'), jest.fn()) as any
    persistence.desktopSaveGuard = {
      prepareWrite: jest.fn(async () => {
        state.roCrate = withNewFile
        return { options: { mtime: 12, etag: 'etag-12' }, crate: withNewFile }
      }),
      completeWrite: jest.fn().mockResolvedValue(undefined),
    }
    const root = new URI('file:///Drive/Dataset')

    await persistence.write(root, local)

    expect(writeJsonObjectFile).toHaveBeenCalledWith(
      {}, root.resolve('ro-crate-metadata.json'), withNewFile,
      expect.any(Function), { mtime: 12, etag: 'etag-12' },
    )
    expect(persistence.desktopSaveGuard.completeWrite).toHaveBeenCalledWith(
      root.resolve('ro-crate-metadata.json'), withNewFile,
    )
    expect(state.isRoCrateDirty(state.roCrate)).toBe(false)
  })

  test('finishes a merged remote save using the provider-loaded crate', async () => {
    const state = new AppStateService()
    state.roCrate = base
    state.setRoCrateSnapshot(base)
    state.roCrate = local
    state.dirty = true

    const generate = jest.fn((crate: unknown) => JSON.stringify(crate))
    const dispose = jest.fn()
    const persistence = createPersistence(state, generate, dispose)

    ;(writeJsonObjectFile as jest.Mock).mockImplementation(async () => {
      state.roCrate = merged
      throw new Error(REMOTE_STORAGE_SAVE_MERGED_MARKER)
    })

    await expect(
      persistence.write(new URI('remote://storage/folder/Dataset'), local),
    ).resolves.toMatchObject({
      previewLimited: false,
      remoteAction: 'merged',
      remoteTarget: {
        providerId: 'test-storage',
        providerLabel: 'Test Storage',
      },
    })

    expect(state.roCrate).toEqual(merged)
    expect(state.isRoCrateDirty(state.roCrate)).toBe(false)
    expect(state.dirty).toBe(false)
    expect(generate).toHaveBeenCalledWith(merged)
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  test('retains the clean provider snapshot after a newer remote reload', async () => {
    const state = new AppStateService()
    state.roCrate = base
    state.setRoCrateSnapshot(base)
    state.roCrate = local
    state.dirty = true

    const dispose = jest.fn()
    const persistence = createPersistence(state, jest.fn(), dispose)

    ;(writeJsonObjectFile as jest.Mock).mockImplementation(async () => {
      state.roCrate = remote
      state.setRoCrateSnapshot(remote)
      state.dirty = false
      throw new Error(REMOTE_STORAGE_SAVE_RELOADED_MARKER)
    })

    await expect(
      persistence.write(new URI('remote://storage/folder/Dataset'), local),
    ).resolves.toMatchObject({
      previewLimited: false,
      remoteAction: 'reloaded',
    })

    expect(state.roCrate).toEqual(remote)
    expect(state.isRoCrateDirty(state.roCrate)).toBe(false)
    expect(state.dirty).toBe(false)
    expect(writeUtf8TextFile).not.toHaveBeenCalled()
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  test('uses the provider operation and marks clean only after it succeeds', async () => {
    const state = new AppStateService()
    state.roCrate = base
    state.setRoCrateSnapshot(base)
    state.roCrate = local
    state.dirty = true
    const writePrepared = jest.fn(async () => ({ status: 'written' as const }))
    const coordinator = {
      ...remoteSaveCoordinator,
      prepareSave: async (resource: URI, content: string) => ({
        providerId: 'test-storage',
        providerLabel: 'Test Storage',
        resource: resource.toString(),
        content,
        transport: 'provider-operation' as const,
        identity: {
          providerId: 'test-storage',
          rootId: 'root-1',
          fileId: 'metadata-1',
          revision: 'revision-1',
          path: '/ro-crate-metadata.json',
        },
        expectedRevision: 'revision-1',
      }),
      writePrepared,
    }
    const persistence = createPersistence(
      state,
      jest.fn((crate: unknown) => JSON.stringify(crate)),
      jest.fn(),
      coordinator,
    )

    await persistence.write(new URI('remote://storage/folder/Dataset'), local)

    expect(writePrepared).toHaveBeenCalledWith(
      expect.objectContaining({
        transport: 'provider-operation',
        expectedRevision: 'revision-1',
      }),
    )
    expect(writeJsonObjectFile).not.toHaveBeenCalled()
    expect(state.isRoCrateDirty(state.roCrate)).toBe(false)
    expect(state.dirty).toBe(false)
  })

  test('keeps the editor dirty when the provider operation rejects a stale save', async () => {
    const state = new AppStateService()
    state.roCrate = base
    state.setRoCrateSnapshot(base)
    state.roCrate = local
    state.dirty = true
    const failure = new Error('The remote revision changed.')
    const coordinator = {
      ...remoteSaveCoordinator,
      prepareSave: async (resource: URI, content: string) => ({
        providerId: 'test-storage',
        providerLabel: 'Test Storage',
        resource: resource.toString(),
        content,
        transport: 'provider-operation' as const,
        identity: {
          providerId: 'test-storage',
          rootId: 'root-1',
          fileId: 'metadata-1',
          revision: 'revision-1',
          path: '/ro-crate-metadata.json',
        },
        expectedRevision: 'revision-1',
      }),
      writePrepared: jest.fn(async () => ({
        status: 'failed' as const,
        error: failure,
      })),
    }
    const persistence = createPersistence(state, jest.fn(), jest.fn(), coordinator)

    await expect(
      persistence.write(new URI('remote://storage/folder/Dataset'), local),
    ).rejects.toThrow('remote revision changed')

    expect(writeUtf8TextFile).not.toHaveBeenCalled()
    expect(state.isRoCrateDirty(state.roCrate)).toBe(true)
    expect(state.dirty).toBe(true)
  })
})
