// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import 'reflect-metadata'

jest.mock('@theia/workspace/lib/browser', () => ({
  WorkspaceCommands: { CLOSE: { id: 'workspace.close' } },
  WorkspaceService: class WorkspaceService {},
}))
jest.mock('@theia/filesystem/lib/browser/file-service', () => ({
  FileService: class FileService {},
}))
jest.mock('rockit-common/lib/browser', () => ({
  MetadataProfileManager: class MetadataProfileManager {},
  RoCrateHtmlGenerator: class RoCrateHtmlGenerator {},
  readUtf8TextFile: jest.fn(),
  writeUtf8TextFile: jest.fn(),
}))
jest.mock('rockit-common/lib/common/ro-crate-entity-name', () => ({
  findMissingRoCrateEntityNames: jest.fn().mockReturnValue([]),
  repairMissingRoCrateEntityNames: jest.fn((crate) => crate),
}))
jest.mock('rockit-loadmask/lib/browser/loadmask-service', () => ({
  LoadMaskService: class LoadMaskService {},
}))
jest.mock('../src/browser/state/ro-crate-dialog', () => ({
  ROCrateDialog: class ROCrateDialog {},
}))
jest.mock('../src/browser/state/ro-crate-id-conversion-dialog', () => ({
  RoCrateIdConversionDialog: class RoCrateIdConversionDialog {},
}))
jest.mock('../src/browser/state/ro-crate-missing-names-dialog', () => ({
  RoCrateMissingNamesDialog: class RoCrateMissingNamesDialog {},
}))

import { URI } from '@theia/core/lib/common/uri'
import {
  ROCrateExternalChangeAction,
  type ROCrateExternalChangeActionValue,
} from '../src/common/app-state-preferences'
import { RoCrateLoaderContribution } from '../src/browser/state/ro-crate-loader'

const currentCrate = {
  '@graph': [{ '@id': './', '@type': 'Dataset', name: 'Current' }],
}
const externalCrate = {
  '@graph': [{ '@id': './', '@type': 'Dataset', name: 'External' }],
}

function createLoader(action: ROCrateExternalChangeActionValue = 'prompt'): any {
  const loader = new RoCrateLoaderContribution() as any
  loader.appStateService = {
    roCrate: currentCrate,
    wasRoCrateSavedRecently: jest.fn().mockReturnValue(false),
    isRoCrateDirty: jest.fn().mockReturnValue(true),
  }
  loader.workspaceService = {
    tryGetRoots: jest.fn().mockReturnValue([
      { resource: new URI('file:///workspace/') },
    ]),
  }
  loader.messageService = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }
  loader.preferenceService = { set: jest.fn().mockResolvedValue(undefined) }
  loader.fileService = {
    resolve: jest.fn().mockResolvedValue({ isDirectory: true }),
  }
  loader.appStatePreferences = { [ROCrateExternalChangeAction]: action }
  loader.metadataFileExistsWithRetry = jest.fn().mockResolvedValue(true)
  loader.readRoCrateJson = jest.fn().mockResolvedValue(externalCrate)
  loader.reloadExternalCrate = jest.fn().mockResolvedValue(undefined)
  loader.lastKnownMetadataJson = JSON.stringify(currentCrate)
  return loader
}

describe('RoCrateLoaderContribution external metadata changes', () => {
  it('preserves the current crate while a local Drive folder is unavailable', async () => {
    const loader = createLoader()
    loader.fileService.resolve.mockRejectedValue(new Error('Drive mount unavailable'))
    loader.ensureMetadataWatch = jest.fn()
    loader.syncIgnoredEntriesFromWorkspace = jest.fn()
    loader.updateState = jest.fn()

    await loader.syncRoCrateFromMountedWorkspace(new URI('file:///workspace/'))

    expect(loader.ensureMetadataWatch).not.toHaveBeenCalled()
    expect(loader.updateState).not.toHaveBeenCalled()
    expect(loader.metadataFileExistsWithRetry).not.toHaveBeenCalled()
  })

  it('does not offer to restore metadata when a streamed file cannot be read', async () => {
    const loader = createLoader()
    loader.readRoCrateJson.mockRejectedValue(new Error('File is still downloading'))
    loader.promptToRestoreInvalidMetadata = jest.fn()
    jest.useFakeTimers()
    try {
      await loader.handleExternalMetadataChange()
      expect(loader.promptToRestoreInvalidMetadata).not.toHaveBeenCalled()
      expect(loader.reloadExternalCrate).not.toHaveBeenCalled()
    } finally {
      jest.clearAllTimers()
      jest.useRealTimers()
    }
  })

  it('lets a mounted-folder integration review a change before the local reload prompt', async () => {
    const loader = createLoader()
    const review = jest.fn().mockResolvedValue(true)
    loader.registerExternalMetadataHandler(review)

    await loader.handleExternalMetadataChange()

    expect(review).toHaveBeenCalledWith(
      new URI('file:///workspace/ro-crate-metadata.json'), externalCrate,
    )
    expect(loader.messageService.info).not.toHaveBeenCalled()
    expect(loader.reloadExternalCrate).not.toHaveBeenCalled()
    expect(loader.lastKnownMetadataJson).toBe(JSON.stringify(externalCrate))
  })

  it('rechecks after an own save so a nearby external edit is not lost', async () => {
    const loader = createLoader('off')
    loader.appStateService.wasRoCrateSavedRecently
      .mockReturnValueOnce(true)
      .mockReturnValue(false)
    jest.useFakeTimers()
    try {
      await loader.handleExternalMetadataChange()
      expect(loader.readRoCrateJson).not.toHaveBeenCalled()

      await jest.advanceTimersByTimeAsync(3200)
      expect(loader.readRoCrateJson).toHaveBeenCalledTimes(1)
      expect(loader.lastKnownMetadataJson).toBe(JSON.stringify(externalCrate))
    } finally {
      jest.clearAllTimers()
      jest.useRealTimers()
    }
  })

  it('does not treat a provisional remote root as missing metadata', async () => {
    const loader = createLoader()
    loader.workspaceService = {
      workspace: undefined,
      tryGetRoots: jest.fn().mockReturnValue([
        { resource: new URI('gdrive://drive/folder/Dataset') },
      ]),
    }
    loader.disposeMetadataWatch = jest.fn()
    loader.ensureMetadataWatch = jest.fn()
    loader.syncIgnoredEntriesFromWorkspace = jest.fn()
    loader.loadMaskService = { show: jest.fn() }

    await loader.syncRoCrateFromWorkspace()

    expect(loader.ensureMetadataWatch).not.toHaveBeenCalled()
    expect(loader.metadataFileExistsWithRetry).not.toHaveBeenCalled()
    expect(loader.loadMaskService.show).not.toHaveBeenCalled()
    expect(loader.hadWorkspaceRoots).toBe(false)
  })

  it('masks a mounted remote workspace until its metadata is initialized', async () => {
    const loader = createLoader()
    const root = new URI('gdrive://drive/folder/Dataset')
    const dispose = jest.fn()
    loader.workspaceService = {
      workspace: { resource: root },
      tryGetRoots: jest.fn().mockReturnValue([{ resource: root }]),
    }
    loader.loadMaskService = {
      show: jest.fn().mockReturnValue({ dispose }),
    }
    loader.ensureMetadataWatch = jest.fn()
    loader.syncIgnoredEntriesFromWorkspace = jest.fn().mockResolvedValue(undefined)
    loader.loadRoCrateWithNormalization = jest.fn().mockResolvedValue(externalCrate)
    loader.loadRoCrateApprovalForMetadata = jest.fn().mockResolvedValue(undefined)
    loader.updateState = jest.fn()
    loader.refreshProfileList = jest.fn().mockResolvedValue(undefined)
    loader.refreshCompleteProfile = jest.fn().mockResolvedValue(undefined)

    await loader.syncRoCrateFromWorkspace()

    expect(loader.loadMaskService.show).toHaveBeenCalledWith({
      message: 'Loading RO-Crate metadata from remote storage…',
      delay: 0,
    })
    expect(loader.updateState).toHaveBeenCalledWith(externalCrate, false, undefined)
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(loader.hadWorkspaceRoots).toBe(true)
  })

  it('shows local and Drive edits together without marking the crate saved', async () => {
    const loader = createLoader()
    const localCrate = {
      '@graph': [{ '@id': './', '@type': 'Dataset', name: 'Local name', description: 'Original' }],
    }
    const mergedCrate = {
      '@graph': [{ '@id': './', '@type': 'Dataset', name: 'Local name', description: 'Drive description' }],
    }
    const state = loader.appStateService
    state.roCrate = localCrate
    state.dirty = true
    state.setRoCrateSnapshot = jest.fn()
    loader.roCrateHistoryService = {
      applyRoCrateChange: jest.fn((crate) => { state.roCrate = crate; return true }),
    }
    loader.refreshProfileList = jest.fn().mockResolvedValue(undefined)
    loader.refreshCompleteProfile = jest.fn().mockResolvedValue(undefined)
    const previousKnownMetadata = loader.lastKnownMetadataJson

    await expect(loader.previewMergedRoCrate(
      'file:///workspace/',
      JSON.stringify(mergedCrate),
      localCrate,
    )).resolves.toBe(true)

    expect(state.roCrate).toEqual(mergedCrate)
    expect(state.dirty).toBe(true)
    expect(state.setRoCrateSnapshot).not.toHaveBeenCalled()
    expect(loader.lastKnownMetadataJson).toBe(previousKnownMetadata)
  })

  it('does not replace edits made while the merge preview was prepared', async () => {
    const loader = createLoader()
    const expectedCrate = loader.appStateService.roCrate
    loader.appStateService.roCrate = {
      '@graph': [{ '@id': './', '@type': 'Dataset', name: 'Later edit' }],
    }
    loader.roCrateHistoryService = { applyRoCrateChange: jest.fn() }

    await expect(loader.previewMergedRoCrate(
      'file:///workspace/',
      JSON.stringify(externalCrate),
      expectedCrate,
    )).resolves.toBe(false)

    expect(loader.roCrateHistoryService.applyRoCrateChange).not.toHaveBeenCalled()
    expect(loader.appStateService.roCrate['@graph'][0].name).toBe('Later edit')
  })

  it('keeps edits made while a clean Drive reload is reading', async () => {
    const loader = createLoader()
    const state = loader.appStateService
    state.isRoCrateDirty.mockReturnValue(false)
    loader.fileService = { exists: jest.fn().mockResolvedValue(true) }
    loader.ensureMetadataWatch = jest.fn()
    let finishRead!: (crate: typeof externalCrate) => void
    loader.loadRoCrateWithNormalization = jest.fn().mockReturnValue(
      new Promise((resolve) => { finishRead = resolve }),
    )
    loader.loadRoCrateApprovalForMetadata = jest.fn().mockResolvedValue(undefined)
    loader.applyRevertedState = jest.fn()

    const reload = loader.revertToSavedRoCrate(undefined, true)
    await new Promise((resolve) => setTimeout(resolve, 0))
    state.roCrate = { '@graph': [{ '@id': './', name: 'New local edit' }] }
    state.isRoCrateDirty.mockReturnValue(true)
    finishRead(externalCrate)

    await expect(reload).resolves.toBe(false)
    expect(loader.applyRevertedState).not.toHaveBeenCalled()
    expect(state.roCrate['@graph'][0].name).toBe('New local edit')
  })

  it('loads the exact merged metadata returned by the Drive write', async () => {
    const loader = createLoader()
    loader.fileService = { exists: jest.fn().mockResolvedValue(true) }
    loader.ensureMetadataWatch = jest.fn()
    loader.normalizeLoadedRoCrate = jest
      .fn()
      .mockImplementation(async (_uri: URI, crate: Record<string, any>) => crate)
    loader.loadRoCrateWithNormalization = jest.fn()
    loader.loadRoCrateApprovalForMetadata = jest.fn().mockResolvedValue(undefined)
    loader.applyRevertedState = jest.fn().mockReturnValue(true)
    loader.refreshProfileList = jest.fn().mockResolvedValue(undefined)
    loader.refreshCompleteProfile = jest.fn().mockResolvedValue(undefined)
    const metadataJson = JSON.stringify(externalCrate)

    await expect(loader.revertToSavedRoCrate(metadataJson)).resolves.toBe(true)

    expect(loader.normalizeLoadedRoCrate).toHaveBeenCalledWith(
      new URI('file:///workspace/ro-crate-metadata.json'),
      externalCrate,
    )
    expect(loader.loadRoCrateWithNormalization).not.toHaveBeenCalled()
    expect(loader.applyRevertedState).toHaveBeenCalledWith(
      externalCrate,
      undefined,
    )
  })

  it('does not read a newer Drive revision over unsaved local edits', async () => {
    const loader = createLoader('auto')
    loader.workspaceService.tryGetRoots.mockReturnValue([
      { resource: new URI('gdrive://drive/folder/Dataset') },
    ])

    await loader.handleExternalMetadataChange()

    expect(loader.metadataFileExistsWithRetry).not.toHaveBeenCalled()
    expect(loader.readRoCrateJson).not.toHaveBeenCalled()
    expect(loader.reloadExternalCrate).not.toHaveBeenCalled()
    expect(loader.lastKnownMetadataJson).toBe(JSON.stringify(currentCrate))
  })

  it('treats Google Drive metadata and approval files as a trusted baseline', async () => {
    const loader = createLoader()
    const remoteApproval = [
      {
        '@id': './',
        approval: [
          {
            propertyName: 'name',
            operation: 'update',
            approved: false,
            timestamp: '2026-11-06T10:00:00.000Z',
          },
        ],
      },
    ]
    loader.readRoCrateApprovalForMetadata = jest
      .fn()
      .mockResolvedValue(remoteApproval)
    loader.maintainApprovalForExternalCrateChange = jest.fn()

    await expect(
      loader.approvalForExternalCrateChange(
        new URI('gdrive://drive/folder/ro-crate-metadata.json'),
        externalCrate,
      ),
    ).resolves.toBe(remoteApproval)

    expect(loader.readRoCrateApprovalForMetadata).toHaveBeenCalledTimes(1)
    expect(loader.maintainApprovalForExternalCrateChange).not.toHaveBeenCalled()
  })

  it('keeps approval tracking for external changes to local workspaces', async () => {
    const loader = createLoader()
    const maintainedApproval = [{ '@id': './', approval: [] }]
    loader.readRoCrateApprovalForMetadata = jest.fn()
    loader.maintainApprovalForExternalCrateChange = jest
      .fn()
      .mockResolvedValue(maintainedApproval)

    await expect(
      loader.approvalForExternalCrateChange(
        new URI('file:///workspace/ro-crate-metadata.json'),
        externalCrate,
      ),
    ).resolves.toBe(maintainedApproval)

    expect(loader.maintainApprovalForExternalCrateChange).toHaveBeenCalledWith(
      new URI('file:///workspace/ro-crate-metadata.json'),
      externalCrate,
    )
    expect(loader.readRoCrateApprovalForMetadata).not.toHaveBeenCalled()
  })

  it.each([
    ['off', false, false],
    ['auto', true, true],
  ] as Array<[ROCrateExternalChangeActionValue, boolean, boolean]>)(
    'applies the %s external-change decision',
    async (action, shouldNotify, shouldReload) => {
      const loader = createLoader(action)

      await loader.handleExternalMetadataChange()

      expect(loader.messageService.info).toHaveBeenCalledTimes(shouldNotify ? 1 : 0)
      expect(loader.reloadExternalCrate).toHaveBeenCalledTimes(shouldReload ? 1 : 0)
      if (action === 'off') {
        expect(loader.lastKnownMetadataJson).toBe(JSON.stringify(externalCrate))
      }
    },
  )

  it('deduplicates concurrent prompts and remembers Always Reload', async () => {
    const loader = createLoader()
    let resolvePrompt: ((choice: string) => void) | undefined
    loader.messageService.info.mockImplementation(
      () => new Promise<string>((resolve) => {
        resolvePrompt = resolve
      }),
    )

    const firstCheck = loader.handleExternalMetadataChange()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(loader.messageService.info).toHaveBeenCalledTimes(1)

    const secondCheck = loader.handleExternalMetadataChange()
    await secondCheck
    expect(loader.messageService.info).toHaveBeenCalledTimes(1)

    const alwaysReload = loader.messageService.info.mock.calls[0][2]
    resolvePrompt?.(alwaysReload)
    await firstCheck

    expect(loader.preferenceService.set).toHaveBeenCalledWith(
      ROCrateExternalChangeAction,
      'auto',
      expect.anything(),
    )
    expect(loader.reloadExternalCrate).toHaveBeenCalledTimes(1)
    expect(loader.externalMetadataPromptInFlight).toBeUndefined()
  })

  it('clears the prompt guard when reloading rejects so a retry can proceed', async () => {
    const loader = createLoader()
    loader.messageService.info.mockImplementation(
      (_message: string, reload: string) => Promise.resolve(reload),
    )
    loader.reloadExternalCrate.mockRejectedValueOnce(new Error('reload failed'))

    await expect(loader.handleExternalMetadataChange()).rejects.toThrow('reload failed')
    expect(loader.externalMetadataPromptInFlight).toBeUndefined()

    await loader.handleExternalMetadataChange()
    expect(loader.messageService.info).toHaveBeenCalledTimes(2)
    expect(loader.reloadExternalCrate).toHaveBeenCalledTimes(2)
  })
})
