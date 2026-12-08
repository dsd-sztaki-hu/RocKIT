// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import 'reflect-metadata'

jest.mock('../src/browser/state/ro-crate-duplicate-ids-dialog', () => ({
  RoCrateDuplicateIdsDialog: class { open = jest.fn(); dispose = jest.fn(); close = jest.fn(); setDuplicates = jest.fn(); showReadError = jest.fn() },
}))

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
jest.mock('../src/browser/state/ro-crate-dialog', () => ({
  ROCrateDialog: class ROCrateDialog {
    private readonly options: any
    constructor(...args: any[]) { this.options = args[6] }
    async open() {
      if ((globalThis as any).__runStructuralGeneration) {
        await this.options?.beforeGenerate?.()
        await this.options?.beforeWrite?.()
      }
    }
  },
}))
jest.mock('../src/browser/state/ro-crate-id-conversion-dialog', () => ({
  RoCrateIdConversionDialog: class RoCrateIdConversionDialog {},
}))
jest.mock('../src/browser/state/ro-crate-missing-names-dialog', () => ({
  RoCrateMissingNamesDialog: class RoCrateMissingNamesDialog {},
}))
jest.mock('../src/browser/state/ro-crate-structural-recovery-dialog', () => ({
  RoCrateStructuralRecoveryDialog: class RoCrateStructuralRecoveryDialog {
    open() { return Promise.resolve((globalThis as any).__structuralRecoveryChoice) }
  },
}))

import { URI } from '@theia/core/lib/common/uri'
import { readUtf8TextFile, writeUtf8TextFile } from 'rockit-common/lib/browser'
import { planRoCrateStructuralRepair } from '../src/common/ro-crate-repair-plan'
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
    resetValidationForLoadedCrate: jest.fn(),
    wasRoCrateSavedRecently: jest.fn().mockReturnValue(false),
    isRoCrateDirty: jest.fn().mockReturnValue(true),
    setRoCrateApprovalSnapshot: jest.fn(),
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
  loader.appStatePreferences = { [ROCrateExternalChangeAction]: action }
  loader.metadataFileExistsWithRetry = jest.fn().mockResolvedValue(true)
  loader.readRoCrateJson = jest.fn().mockResolvedValue(externalCrate)
  loader.reloadExternalCrate = jest.fn().mockResolvedValue(undefined)
  loader.lastKnownMetadataJson = JSON.stringify(currentCrate)
  return loader
}

describe('RoCrateLoaderContribution duplicate IDs', () => {
  const uri = new URI('file:///workspace/ro-crate-metadata.json')
  const duplicateCrate = { '@graph': [
    { '@id': '#a', name: 'Entity A', '@type': 'Person' },
    { '@id': '#a', name: 'Entity B', '@type': 'Organization' },
  ] }
  const pausedLoader = () => {
    const loader = createLoader()
    loader.roCrateHistoryService = { clear: jest.fn() }
    loader.appStateService.setRoCrateSnapshot = jest.fn()
    loader.readRoCrateJson.mockResolvedValue(duplicateCrate)
    return loader
  }

  beforeEach(() => jest.useFakeTimers())
  afterEach(() => { jest.clearAllTimers(); jest.useRealTimers() })

  it('pauses before ID conversion or missing-name repair and leaves the file untouched', async () => {
    const loader = pausedLoader()
    loader.ensureRelativeIdsIfNeeded = jest.fn()
    loader.ensureEntityNames = jest.fn()
    await expect(loader.loadRoCrateWithNormalization(uri)).rejects.toThrow('deferred')
    expect(loader.appStateService.roCrate).toBeUndefined()
    expect(loader.blockedDuplicateIds[0].entries.map((entry: any) => entry.name)).toEqual(['Entity A', 'Entity B'])
    expect(loader.blockedMetadataUri).toEqual(uri)
    expect(loader.ensureRelativeIdsIfNeeded).not.toHaveBeenCalled()
    expect(loader.ensureEntityNames).not.toHaveBeenCalled()
  })

  it('blocks externally introduced duplicates before any reload-or-ignore prompt', async () => {
    const loader = pausedLoader()
    await loader.handleExternalMetadataChange()
    expect(loader.appStateService.roCrate).toBeUndefined()
    expect(loader.messageService.info).not.toHaveBeenCalled()
    expect(loader.reloadExternalCrate).not.toHaveBeenCalled()
  })

  it('keeps the pause for malformed JSON and resumes only after duplicates are corrected', async () => {
    const loader = pausedLoader()
    await expect(loader.ensureUniqueEntityIds(uri, duplicateCrate)).rejects.toThrow('deferred')
    const dialog = { dispose: jest.fn(), close: jest.fn(), setDuplicates: jest.fn(), showReadError: jest.fn() }
    loader.duplicateIdsDialog = dialog
    loader.readRoCrateJson.mockRejectedValueOnce(new Error('Invalid JSON'))
    loader.messageService.error = jest.fn()
    loader.refresh = jest.fn(async () => loader.ensureUniqueEntityIds(uri, currentCrate))
    await loader.recheckDuplicateIds()
    expect(loader.refresh).not.toHaveBeenCalled()
    expect(loader.messageService.error).toHaveBeenCalledTimes(1)
    await loader.recheckDuplicateIds()
    expect(loader.refresh).not.toHaveBeenCalled()
    loader.readRoCrateJson.mockResolvedValue(currentCrate)
    await loader.recheckDuplicateIds()
    expect(loader.refresh).toHaveBeenCalledTimes(1)
    expect(loader.blockedMetadataUri).toBeUndefined()
    expect(dialog.dispose).toHaveBeenCalled()
    expect(dialog.setDuplicates).toHaveBeenCalledTimes(1)
  })
})

describe('RoCrateLoaderContribution external metadata changes', () => {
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

describe('RoCrateLoaderContribution structural load detection', () => {
  const validCrate = {
    '@context': 'https://w3id.org/ro/crate/1.1/context',
    '@graph': [
      { '@id': 'ro-crate-metadata.json', '@type': 'CreativeWork', about: { '@id': './' } },
      { '@id': './', '@type': 'Dataset', name: 'Example' },
    ],
  }

  it.each([
    ['missing context', { '@graph': validCrate['@graph'] }, 'missing-context'],
    ['missing graph', { '@context': validCrate['@context'] }, 'missing-graph'],
    ['missing descriptor', { '@context': validCrate['@context'], '@graph': [validCrate['@graph'][1]] }, 'missing-descriptor'],
  ])('keeps a crate with %s unchanged and marks it invalid', async (_label, crate, code) => {
    const loader = createLoader()
    loader.readRoCrateJson.mockResolvedValue(crate)
    loader.ensureRelativeIdsIfNeeded = jest.fn()
    loader.ensureEntityNames = jest.fn()
    loader.roCrateHistoryService = { clear: jest.fn() }
    loader.appStateService.setRoCrateSnapshot = jest.fn()
    loader.appStateService.dirty = false
    loader.normalizeCrate = jest.fn().mockReturnValue(JSON.stringify(crate))

    const loaded = await loader.loadRoCrateWithNormalization(new URI('file:///workspace/ro-crate-metadata.json'))
    loader.updateState(loaded, false)

    expect(loaded).toBe(crate)
    expect(loader.ensureRelativeIdsIfNeeded).not.toHaveBeenCalled()
    expect(loader.ensureEntityNames).not.toHaveBeenCalled()
    expect(loader.appStateService.isROCrateInvalid).toBe(true)
    expect(loader.messageService.error).toHaveBeenCalledTimes(1)
    expect(loader.appStateService.resetValidationForLoadedCrate).toHaveBeenCalledWith([
      expect.objectContaining({ code }),
    ])
  })
})

describe('RoCrateLoaderContribution structural recovery', () => {
  const metadataUri = new URI('file:///workspace/ro-crate-metadata.json')
  const crate = {
    '@graph': [
      { '@id': 'ro-crate-metadata.json', '@type': 'CreativeWork', about: { '@id': './' }, conformsTo: { '@id': 'https://w3id.org/ro/crate/1.1' } },
      { '@id': './', '@type': 'Dataset', name: 'Example' },
    ],
  }
  const originalText = JSON.stringify(crate)

  it('does not turn an invalid external JSON change into an AI approval', async () => {
    const loader = createLoader()
    loader.reloadExternalCrate = RoCrateLoaderContribution.prototype['reloadExternalCrate'].bind(loader)
    loader.loadRoCrateWithNormalization = jest.fn().mockResolvedValue(crate)
    loader.loadRoCrateApprovalForMetadata = jest.fn().mockResolvedValue(undefined)
    loader.maintainApprovalForExternalCrateChange = jest.fn()
    loader.updateState = jest.fn()
    loader.appStateService.isROCrateInvalid = true
    loader.refreshProfileList = jest.fn().mockResolvedValue(undefined)
    loader.refreshCompleteProfile = jest.fn().mockResolvedValue(undefined)
    loader.promptForStructuralRecovery = jest.fn()

    await loader.reloadExternalCrate(metadataUri)

    expect(loader.maintainApprovalForExternalCrateChange).not.toHaveBeenCalled()
    expect(loader.updateState).toHaveBeenCalledWith(crate, false, undefined)
  })

  afterEach(() => {
    delete (globalThis as any).__structuralRecoveryChoice
    delete (globalThis as any).__runStructuralGeneration
    jest.mocked(readUtf8TextFile).mockReset()
    jest.mocked(writeUtf8TextFile).mockReset()
  })

  it('passes the selected repair to the guarded write path', async () => {
    const loader = createLoader()
    ;(globalThis as any).__structuralRecoveryChoice = 'apply-repair'
    jest.mocked(readUtf8TextFile).mockResolvedValue(originalText)
    loader.applyStructuralRepair = jest.fn().mockResolvedValue(undefined)

    await loader.promptForStructuralRecovery(metadataUri)

    expect(loader.applyStructuralRepair).toHaveBeenCalledWith(
      metadataUri, originalText, crate, planRoCrateStructuralRepair(crate),
    )
  })

  it('copies the unchanged original before writing a repaired crate', async () => {
    const loader = createLoader()
    const copy = jest.fn().mockResolvedValue(undefined)
    loader.fileService = {
      createFolder: jest.fn().mockResolvedValue(undefined),
      exists: jest.fn().mockResolvedValue(false),
      copy,
    }
    loader.roCrateHtmlGenerator = { generate: jest.fn().mockReturnValue('<html></html>') }
    loader.appStateService.beginRoCrateSave = jest.fn()
    loader.appStateService.endRoCrateSave = jest.fn()
    loader.syncRoCrateFromWorkspace = jest.fn().mockResolvedValue(undefined)
    jest.mocked(readUtf8TextFile).mockResolvedValue(originalText)
    jest.mocked(writeUtf8TextFile).mockResolvedValue(undefined)

    await loader.applyStructuralRepair(metadataUri, originalText, crate, planRoCrateStructuralRepair(crate))

    expect(copy).toHaveBeenCalledWith(metadataUri, expect.any(URI), { overwrite: false })
    expect(copy.mock.calls[0][1].toString()).toContain('/.rockit/backups/ro-crate-metadata-')
    expect(copy.mock.invocationCallOrder[0]).toBeLessThan(jest.mocked(writeUtf8TextFile).mock.invocationCallOrder[0])
    const written = JSON.parse(jest.mocked(writeUtf8TextFile).mock.calls[0][2])
    expect(written['@context']).toBe('https://w3id.org/ro/crate/1.1/context')
    expect(written['@graph']).toEqual(crate['@graph'])
    expect(loader.syncRoCrateFromWorkspace).toHaveBeenCalledTimes(1)
  })

  it('does not back up or overwrite when the metadata changed after preview', async () => {
    const loader = createLoader()
    loader.fileService = { createFolder: jest.fn(), copy: jest.fn() }
    jest.mocked(readUtf8TextFile).mockResolvedValue(`${originalText}\n`)

    await expect(loader.applyStructuralRepair(
      metadataUri, originalText, crate, planRoCrateStructuralRepair(crate),
    )).rejects.toThrow('changed after the recovery preview')
    expect(loader.fileService.copy).not.toHaveBeenCalled()
    expect(writeUtf8TextFile).not.toHaveBeenCalled()
  })

  it('requires a backup before structural regeneration proceeds', async () => {
    const loader = createLoader()
    ;(globalThis as any).__structuralRecoveryChoice = 'regenerate'
    ;(globalThis as any).__runStructuralGeneration = true
    jest.mocked(readUtf8TextFile).mockResolvedValue(originalText)
    const copy = jest.fn().mockResolvedValue(undefined)
    loader.fileService = {
      createFolder: jest.fn().mockResolvedValue(undefined),
      exists: jest.fn().mockResolvedValue(false),
      copy,
    }
    loader.syncRoCrateFromWorkspace = jest.fn().mockResolvedValue(undefined)

    await loader.promptForStructuralRecovery(metadataUri)

    expect(copy).toHaveBeenCalledTimes(1)
    expect(copy.mock.calls[0][1].toString()).toContain('/.rockit/backups/')
    expect(loader.syncRoCrateFromWorkspace).toHaveBeenCalledTimes(1)
  })

  it('stops regeneration when metadata changes during generation', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    const loader = createLoader()
    ;(globalThis as any).__structuralRecoveryChoice = 'regenerate'
    ;(globalThis as any).__runStructuralGeneration = true
    jest.mocked(readUtf8TextFile)
      .mockResolvedValueOnce(originalText)
      .mockResolvedValueOnce(originalText)
      .mockResolvedValueOnce(originalText)
      .mockResolvedValueOnce(`${originalText}\n`)
    loader.fileService = {
      createFolder: jest.fn().mockResolvedValue(undefined),
      exists: jest.fn().mockResolvedValue(false),
      copy: jest.fn().mockResolvedValue(undefined),
    }
    loader.syncRoCrateFromWorkspace = jest.fn()

    await loader.promptForStructuralRecovery(metadataUri)

    expect(loader.fileService.copy).toHaveBeenCalledTimes(1)
    expect(loader.messageService.error).toHaveBeenCalledTimes(1)
    expect(loader.syncRoCrateFromWorkspace).not.toHaveBeenCalled()
    log.mockRestore()
  })
})
