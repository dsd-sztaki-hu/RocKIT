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
  }),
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
): RoCratePersistenceService => {
  const persistence = new RoCratePersistenceService()
  const dependencies = persistence as unknown as Record<string, unknown>
  dependencies.fileService = {}
  dependencies.htmlGenerator = { generate }
  dependencies.loadMaskService = {
    show: () => ({ update: jest.fn(), dispose }),
  }
  dependencies.appStateService = state
  dependencies.remoteSaveCoordinator = remoteSaveCoordinator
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
    )
    expect(writeUtf8TextFile).toHaveBeenCalledWith(
      {},
      root.resolve('ro-crate-preview.html'),
      JSON.stringify(local),
    )
    expect(state.isRoCrateDirty(state.roCrate)).toBe(false)
    expect(state.dirty).toBe(false)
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
})
