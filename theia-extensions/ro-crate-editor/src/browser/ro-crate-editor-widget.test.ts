// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import 'reflect-metadata'

const mockConfirmDialogOpen = jest.fn().mockResolvedValue(true)
jest.mock('@theia/core/lib/browser/dialogs', () => ({
  ...jest.requireActual('@theia/core/lib/browser/dialogs'),
  ConfirmDialog: class {
    open = mockConfirmDialogOpen
  },
}))

jest.mock('@theia/workspace/lib/browser', () => ({
  WorkspaceCommands: { CLOSE: { id: 'workspace.close' } },
  WorkspaceService: class WorkspaceService {},
}))
jest.mock('rockit-common/lib/browser', () => ({
  MetadataProfileManager: class MetadataProfileManager {},
  SchemaValidatorManager: class SchemaValidatorManager {},
  writeUtf8TextFile: jest.fn(),
}))
jest.mock('rockit-common/lib/common/ro-crate-entity-name', () => ({
  findMissingRoCrateEntityNames: jest.fn().mockReturnValue([]),
  repairMissingRoCrateEntityNames: jest.fn((crate) => crate),
}))
jest.mock('app-state/lib/browser/state/ro-crate-history-service', () => ({
  RoCrateHistoryService: class RoCrateHistoryService {},
}))
jest.mock('app-state/lib/browser/state/ro-crate-missing-names-dialog', () => ({
  RoCrateMissingNamesDialog: class RoCrateMissingNamesDialog {},
}))
jest.mock('rockit-loadmask/lib/browser/loadmask-service', () => ({
  LoadMaskService: class LoadMaskService {},
}))
jest.mock('save-ro-crate/lib/browser/ro-crate-persistence-service', () => ({
  RoCratePersistenceService: class RoCratePersistenceService {},
}))
jest.mock('./recrate-wrapper', () => ({
  RecrateCrateBuilderWrapper: jest.fn(),
}))

import { RoCrateEditorWidget } from './ro-crate-editor-widget'

const crateWithFileId = (fileId: string): Record<string, any> => ({
  '@context': 'https://w3id.org/ro/crate/1.1/context',
  '@graph': [
    {
      '@id': 'ro-crate-metadata.json',
      '@type': 'CreativeWork',
      about: { '@id': './' },
      conformsTo: { '@id': 'https://w3id.org/ro/crate/1.1' },
    },
    {
      '@id': './',
      '@type': 'Dataset',
      name: 'Root dataset',
      hasPart: [{ '@id': fileId }],
    },
    {
      '@id': fileId,
      '@type': 'File',
      name: 'Dinosaur image',
      encodingFormat: 'image/jpeg',
    },
  ],
})

describe('RoCrateEditorWidget profile removal history', () => {
  it('leaves the crate untouched when profile removal is cancelled', async () => {
    mockConfirmDialogOpen.mockResolvedValueOnce(false)
    const crate = crateWithFileId('dino.jpg')
    const widget = new RoCrateEditorWidget() as any
    widget.appStateService = { roCrate: crate }
    widget.loadMaskService = { show: jest.fn() }

    await widget.handleRemoveProfile({
      entityId: './',
      tab: { profileUrl: 'https://example.org/profile', name: 'Example' },
    })

    expect(widget.appStateService.roCrate).toBe(crate)
    expect(widget.loadMaskService.show).not.toHaveBeenCalled()
  })

  it.each(['reference', 'array', 'string'])(
    'restores all removed metadata with Undo (%s association)',
    async (associationKind) => {
      const profileUrl = 'https://example.org/profile'
      const reference = { '@id': profileUrl }
      const association =
        associationKind === 'array'
          ? [reference, { '@id': 'https://example.org/other-profile' }]
          : associationKind === 'string'
            ? profileUrl
            : reference
      const originalCrate = crateWithFileId('dino.jpg')
      Object.assign(originalCrate['@graph'][1], {
        conformsTo: association,
        description: 'Original description',
        creator: [{ '@id': '#person' }],
      })
      originalCrate['@graph'].push(
        {
          '@id': '#person',
          '@type': 'Person',
          name: 'Ada',
          affiliation: { '@id': '#organization' },
        },
        {
          '@id': '#organization',
          '@type': 'Organization',
          name: 'Original organization',
        },
      )
      const before = JSON.parse(JSON.stringify(originalCrate))
      const { RoCrateHistoryService } = jest.requireActual(
        'app-state/lib/browser/state/ro-crate-history-service',
      )
      const history = new RoCrateHistoryService()
      const widget = new RoCrateEditorWidget() as any
      widget.assignedEntityId = './'
      widget.localSelectedEntityId = './'
      widget.localCrate = originalCrate
      widget.localProfile = {
        classes: {
          Dataset: {
            inputs: [
              { name: 'description', group: 'Example' },
              { name: 'creator', group: 'Example' },
            ],
          },
        },
      }
      widget.baseProfile = { classes: {} }
      widget.appStateService = {
        roCrate: originalCrate,
        isRoCrateDirty: jest.fn(
          (crate) => JSON.stringify(crate) !== JSON.stringify(before),
        ),
      }
      history.appStateService = widget.appStateService
      widget.roCrateHistoryService = history
      widget.loadMaskService = { show: jest.fn().mockReturnValue({ dispose: jest.fn() }) }
      widget.profileManagerService = {
        nameWithoutMetadataSuffix: jest.fn().mockReturnValue('Example'),
      }
      widget.messageService = { info: jest.fn(), error: jest.fn() }
      widget.update = jest.fn()
      widget.updateDirtyStateForCurrentEntity = jest.fn()
      widget.setDirtyState = jest.fn()
      widget.updateProfileWithEntitySchemas = jest.fn().mockResolvedValue(undefined)
      widget.validateCurrentCrate = jest.fn().mockResolvedValue(undefined)
      widget.onContentChangedEmitter = { fire: jest.fn() }
      const originalAnimationFrame = window.requestAnimationFrame
      window.requestAnimationFrame = jest.fn((callback) => {
        callback(0)
        return 0
      })

      try {
        await widget.handleRemoveProfile({
          entityId: './',
          tab: { profileUrl, name: 'Example' },
        })
        const removedCrate = JSON.parse(JSON.stringify(widget.appStateService.roCrate))
        const root = removedCrate['@graph'].find((entity: any) => entity['@id'] === './')
        expect(root).not.toHaveProperty('description')
        expect(root).not.toHaveProperty('creator')
        if (associationKind === 'array') {
          expect(root.conformsTo).toEqual([
            { '@id': 'https://example.org/other-profile' },
          ])
        } else {
          expect(root).not.toHaveProperty('conformsTo')
        }
        expect(removedCrate['@graph'].map((entity: any) => entity['@id'])).toEqual([
          'ro-crate-metadata.json',
          './',
          'dino.jpg',
        ])
        expect(originalCrate).toEqual(before)
        expect(history.getDebugSnapshot().undoCount).toBe(1)

        history.undo()
        expect(widget.appStateService.roCrate).toEqual(before)
        expect(widget.appStateService.dirty).toBe(false)
        expect(history.canUndo()).toBe(false)
        history.redo()
        expect(widget.appStateService.roCrate).toEqual(removedCrate)
        expect(widget.appStateService.dirty).toBe(true)
        history.undo()
        expect(widget.appStateService.roCrate).toEqual(before)
      } finally {
        window.requestAnimationFrame = originalAnimationFrame
      }
    },
  )
})

describe('RoCrateEditorWidget dirty state', () => {
  it('forces the embedded editor to remount after a Drive reload', () => {
    const widget = new RoCrateEditorWidget() as any
    const mergedCrate = crateWithFileId('merged.jpg')
    widget.appStateService = { dirty: false, roCrate: mergedCrate, roCrateStructuralErrors: [] }
    widget.assignedEntityId = './'
    widget.setDirtyState = jest.fn()
    widget.updateTitleLabel = jest.fn()
    widget.update = jest.fn()
    widget.localCrate = crateWithFileId('original.jpg')
    const before = (widget.render() as any).props.children

    widget.resetDirtyStateAfterRoCrateReload(mergedCrate)
    const after = (widget.render() as any).props.children

    expect(widget.localCrate).toBe(mergedCrate)
    expect(widget.recrateReloadRevision).toBe(1)
    expect(after.props.crate).toBe(mergedCrate)
    expect(after.key).not.toBe(before.key)
    expect(widget.setDirtyState).toHaveBeenCalledWith(false)
    expect(widget.update).toHaveBeenCalledTimes(1)
  })

  it('shows a merge preview while keeping the editor unsaved', () => {
    const widget = new RoCrateEditorWidget() as any
    const mergedCrate = crateWithFileId('drive-edit.jpg')
    widget.appStateService = { dirty: true, roCrate: mergedCrate, roCrateStructuralErrors: [] }
    widget.assignedEntityId = './'
    widget.setDirtyState = jest.fn()
    widget.updateTitleLabel = jest.fn()
    widget.update = jest.fn()

    widget.resetDirtyStateAfterRoCrateReload(mergedCrate)
    const editor = (widget.render() as any).props.children

    expect(editor.props.crate).toBe(mergedCrate)
    expect(widget.setDirtyState).toHaveBeenCalledWith(true)
  })

  it('does not write an approval sidecar merely because approval state was loaded', () => {
    const widget = new RoCrateEditorWidget() as any
    const approval = [{ '@id': './', approval: [] }]
    widget.update = jest.fn()
    widget.writeRoCrateApprovalFile = jest.fn()

    widget.handleRoCrateApprovalStateChange(approval)

    expect(widget.localRoCrateApproval).toBe(approval)
    expect(widget.writeRoCrateApprovalFile).not.toHaveBeenCalled()
    expect(widget.update).toHaveBeenCalledTimes(1)
  })

  it('keeps approval decisions in memory until the editor is saved', async () => {
    const crate = crateWithFileId('dino.jpg')
    const widget = new RoCrateEditorWidget() as any
    const writeRoCrateApprovalFile = jest.fn()

    widget.localRoCrateApproval = [{
      '@id': 'dino.jpg',
      approval: [{
        propertyName: 'name',
        previousValue: 'Dinosaur',
        operation: 'update',
        approved: false,
        timestamp: '2026-11-17T00:00:00.000Z',
      }],
    }]
    widget.appStateService = {
      roCrate: crate,
      roCrateApproval: widget.localRoCrateApproval,
      dirty: false,
      isRoCrateDirty: jest.fn().mockReturnValue(true),
    }
    widget.roCrateHistoryService = {
      applyRoCrateApprovalChange: jest.fn((approval) => {
        widget.appStateService.roCrateApproval = approval
      }),
    }
    widget.writeRoCrateApprovalFile = writeRoCrateApprovalFile
    widget.setDirtyState = jest.fn()
    widget.onContentChangedEmitter = { fire: jest.fn() }
    widget.update = jest.fn()

    await widget.handleSaveRoCrateApproval({
      roCrateApproval: [],
      decision: 'reject',
    })

    expect(writeRoCrateApprovalFile).not.toHaveBeenCalled()
    expect(widget.appStateService.dirty).toBe(true)
    expect(widget.setDirtyState).toHaveBeenCalledWith(true)
    expect(widget.onContentChangedEmitter.fire).toHaveBeenCalled()
  })

  it('persists accepted approval decisions immediately', async () => {
    const crate = crateWithFileId('dino.jpg')
    const widget = new RoCrateEditorWidget() as any
    const acceptedApproval = [{
      '@id': 'dino.jpg',
      approval: [{
        propertyName: 'name',
        previousValue: 'Dinosaur',
        operation: 'update',
        approved: true,
        timestamp: '2026-11-17T00:00:00.000Z',
      }],
    }]
    const writeRoCrateApprovalFile = jest.fn().mockResolvedValue(undefined)
    const markRoCrateApprovalSaved = jest.fn()

    widget.localRoCrateApproval = [{
      '@id': 'dino.jpg',
      approval: [{
        propertyName: 'name',
        previousValue: 'Dinosaur',
        operation: 'update',
        approved: false,
        timestamp: '2026-11-17T00:00:00.000Z',
      }],
    }]
    widget.appStateService = {
      roCrate: crate,
      roCrateApproval: widget.localRoCrateApproval,
      dirty: false,
      isRoCrateDirty: jest.fn().mockReturnValue(false),
      markRoCrateApprovalSaved,
    }
    widget.roCrateHistoryService = {
      applyRoCrateApprovalChange: jest.fn((approval) => {
        widget.appStateService.roCrateApproval = approval
      }),
    }
    widget.writeRoCrateApprovalFile = writeRoCrateApprovalFile
    widget.setDirtyState = jest.fn()
    widget.onContentChangedEmitter = { fire: jest.fn() }
    widget.update = jest.fn()

    await widget.handleSaveRoCrateApproval({
      roCrateApproval: acceptedApproval,
      decision: 'accept',
    })

    expect(writeRoCrateApprovalFile).toHaveBeenCalledWith(acceptedApproval)
    expect(markRoCrateApprovalSaved).toHaveBeenCalledWith(acceptedApproval)
    expect(widget.appStateService.dirty).toBe(false)
    expect(widget.setDirtyState).toHaveBeenCalledWith(false)
  })

  it('stays dirty when rejecting an external entity-id rename changes the crate in memory', async () => {
    const externallyRenamedCrate = crateWithFileId('dino1111.jpg')
    const rejectedCrate = crateWithFileId('dino11.jpg')
    const widget = new RoCrateEditorWidget() as any

    widget.assignedEntityId = 'dino1111.jpg'
    widget.localSelectedEntityId = 'dino1111.jpg'
    widget.baselineEntityId = 'dino1111.jpg'
    widget.baselineEntitySnapshot = widget.serializeEntitySnapshot(
      'dino1111.jpg',
      externallyRenamedCrate,
    )
    widget.dirtyState = false
    widget.setDirtyState = jest.fn((dirty: boolean) => {
      widget.dirtyState = dirty
    })
    widget.updateTitleLabel = jest.fn()
    widget.update = jest.fn()
    widget.validateCurrentCrate = jest.fn().mockResolvedValue(undefined)
    widget.onContentChangedEmitter = { fire: jest.fn() }
    widget.roCrateHistoryService = { applyRoCrateChange: jest.fn() }
    widget.appStateService = {
      roCrate: externallyRenamedCrate,
      dirty: false,
      isRoCrateDirty: jest.fn().mockReturnValue(true),
      registerEntityEditor: jest.fn(),
    }

    await widget.handleSaveCrate({
      crate: rejectedCrate,
      entityId: 'dino11.jpg',
    })

    expect(widget.appStateService.roCrate).toBe(rejectedCrate)
    expect(widget.getAssignedEntityId()).toBe('dino11.jpg')
    expect(widget.appStateService.dirty).toBe(true)
    expect(widget.dirty).toBe(true)
  })

  it('stays dirty after a failed disk save and can retry successfully', async () => {
    const crate = crateWithFileId('dino.jpg')
    const widget = new RoCrateEditorWidget() as any
    const persistenceError = new Error('disk unavailable')

    widget.appStateService = {
      roCrate: crate,
      roCrateApproval: undefined,
      dirty: true,
      markRoCrateApprovalSaved: jest.fn(),
    }
    widget.workspaceService = {
      tryGetRoots: jest.fn().mockReturnValue([{ resource: {} }]),
    }
    widget.persistenceService = {
      write: jest.fn().mockRejectedValueOnce(persistenceError),
    }
    widget.messageService = { error: jest.fn() }
    widget.writeRoCrateApprovalFile = jest.fn().mockResolvedValue(undefined)
    widget.captureEntityBaseline = jest.fn()
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined)

    try {
      await widget.save()

      expect(widget.appStateService.dirty).toBe(true)
      expect(widget.messageService.error).toHaveBeenCalledWith(
        expect.stringContaining('disk unavailable'),
      )
      expect(widget.captureEntityBaseline).not.toHaveBeenCalled()
      expect(widget.persistPromise).toBeUndefined()

      widget.persistenceService.write.mockImplementationOnce(async () => {
        widget.appStateService.dirty = false
      })
      await widget.save()

      expect(widget.persistenceService.write).toHaveBeenCalledTimes(2)
      expect(widget.appStateService.dirty).toBe(false)
      expect(widget.captureEntityBaseline).toHaveBeenCalledWith('./', crate)
      expect(widget.persistPromise).toBeUndefined()
    } finally {
      errorSpy.mockRestore()
    }
  })
})

describe('RoCrateEditorWidget entity fallback', () => {
  it('keeps the editor open and falls back to the root when the active entity is removed', async () => {
    const externallyRenamedCrate = crateWithFileId('dino1111.jpg')
    const rejectedCrate = crateWithFileId('dino11.jpg')
    const subscriptions: Array<(value: any) => unknown> = []
    const disposable = { dispose: jest.fn() }
    const widget = new RoCrateEditorWidget() as any

    widget.close = jest.fn()
    widget.update = jest.fn()
    widget.updateTitleLabel = jest.fn()
    widget.validateCurrentCrate = jest.fn().mockResolvedValue(undefined)
    widget.updateProfileWithEntitySchemas = jest.fn().mockResolvedValue(undefined)
    widget.profileManagerService = {
      onDidChangeProfiles: jest.fn().mockReturnValue(disposable),
    }
    widget.messageService = {
      info: jest.fn(),
      error: jest.fn(),
    }
    widget.appStateService = {
      EIRCEIA: { 'test-editor': 'dino1111.jpg' },
      roCrate: externallyRenamedCrate,
      roCrateApproval: undefined,
      completeProfile: undefined,
      profileList: [],
      schemaSelectorContext: undefined,
      getInitialProfileTemplate: jest.fn().mockReturnValue({}),
      registerEntityEditor: jest.fn(),
      onDidChangeSelector: jest.fn(
        () => (listener: (value: any) => unknown) => {
          subscriptions.push(listener)
          return disposable
        },
      ),
    }

    await widget.initialize({
      instanceId: 'test-editor',
      entityId: 'dino1111.jpg',
    })

    expect(subscriptions).not.toHaveLength(0)
    await subscriptions[0](rejectedCrate)

    expect(widget.close).not.toHaveBeenCalled()
    expect(widget.getAssignedEntityId()).toBe('./')
    expect(widget.appStateService.registerEntityEditor).toHaveBeenLastCalledWith(
      'test-editor',
      './',
    )
  })

  it('selects the root before handleSaveCrate synchronously publishes a rejected crate', async () => {
    const externallyRenamedCrate = crateWithFileId('dino1111.jpg')
    const rejectedCrate = crateWithFileId('dino11.jpg')
    const subscriptions: Array<(value: any) => unknown> = []
    const publicationPromises: Array<Promise<unknown>> = []
    const entityIdsObservedDuringPublication: Array<string | undefined> = []
    const disposable = { dispose: jest.fn() }
    let currentCrate = externallyRenamedCrate
    let widget: any

    const appStateService: any = {
      EIRCEIA: { 'save-test-editor': 'dino1111.jpg' },
      roCrateApproval: undefined,
      completeProfile: undefined,
      profileList: [],
      schemaSelectorContext: undefined,
      dirty: false,
      getInitialProfileTemplate: jest.fn().mockReturnValue({}),
      isRoCrateDirty: jest.fn().mockReturnValue(true),
      registerEntityEditor: jest.fn(),
      onDidChangeSelector: jest.fn(
        () => (listener: (value: any) => unknown) => {
          subscriptions.push(listener)
          return disposable
        },
      ),
    }
    Object.defineProperty(appStateService, 'roCrate', {
      configurable: true,
      get: () => currentCrate,
      set: (nextCrate) => {
        if (nextCrate === currentCrate) {
          return
        }
        currentCrate = nextCrate
        entityIdsObservedDuringPublication.push(widget.getAssignedEntityId())
        const result = subscriptions[0]?.(nextCrate)
        publicationPromises.push(Promise.resolve(result))
      },
    })

    widget = new RoCrateEditorWidget() as any
    widget.close = jest.fn()
    widget.update = jest.fn()
    widget.updateTitleLabel = jest.fn()
    widget.validateCurrentCrate = jest.fn().mockResolvedValue(undefined)
    widget.updateProfileWithEntitySchemas = jest.fn().mockResolvedValue(undefined)
    widget.profileManagerService = {
      onDidChangeProfiles: jest.fn().mockReturnValue(disposable),
    }
    widget.messageService = {
      info: jest.fn(),
      error: jest.fn(),
    }
    widget.appStateService = appStateService
    widget.roCrateHistoryService = {
      applyRoCrateChange: jest.fn((nextCrate) => {
        // The real history service publishes app state synchronously.
        appStateService.roCrate = nextCrate
        return true
      }),
    }

    await widget.initialize({
      instanceId: 'save-test-editor',
      entityId: 'dino1111.jpg',
    })

    await widget.handleSaveCrate({
      crate: rejectedCrate,
      // Recrate still reports the entity that Reject All just removed.
      entityId: 'dino1111.jpg',
    })
    await Promise.all(publicationPromises)

    expect(widget.roCrateHistoryService.applyRoCrateChange).toHaveBeenCalledWith(
      rejectedCrate,
      expect.any(Object),
    )
    expect(entityIdsObservedDuringPublication).toEqual(['./'])
    expect(widget.close).not.toHaveBeenCalled()
    expect(widget.getAssignedEntityId()).toBe('./')
    expect(appStateService.registerEntityEditor).toHaveBeenLastCalledWith(
      'save-test-editor',
      './',
    )
    expect(appStateService.roCrate).toBe(rejectedCrate)
  })
})

describe('RoCrateEditorWidget validation scope', () => {
  it('validates all changed entities when a save adds a non-root entity', async () => {
    const initialCrate = crateWithFileId('dino.jpg')
    const crateWithAuthor = {
      ...initialCrate,
      '@graph': [
        ...initialCrate['@graph'].map((entity: Record<string, any>) =>
          entity['@id'] === './'
            ? { ...entity, author: [{ '@id': '#author' }] }
            : entity,
        ),
        {
          '@id': '#author',
          '@type': 'author',
          name: 'Ada Example',
        },
      ],
    }
    const subscriptions: Array<(value: any) => unknown> = []
    const disposable = { dispose: jest.fn() }
    const baseProfile = { classes: {} }
    const widget = new RoCrateEditorWidget() as any

    widget.update = jest.fn()
    widget.updateTitleLabel = jest.fn()
    widget.validateCurrentCrate = jest.fn().mockResolvedValue(undefined)
    widget.updateProfileWithEntitySchemas = jest.fn().mockResolvedValue(undefined)
    widget.schemaManagerService = {
      onDidChangeSchemas: jest.fn().mockReturnValue(disposable),
    }
    widget.profileManagerService = {
      onDidChangeProfiles: jest.fn().mockReturnValue(disposable),
    }
    widget.messageService = {
      info: jest.fn(),
      error: jest.fn(),
    }
    widget.appStateService = {
      EIRCEIA: { 'validation-test-editor': './' },
      roCrate: initialCrate,
      roCrateApproval: undefined,
      completeProfile: undefined,
      profileList: [],
      schemaSelectorContext: undefined,
      getInitialProfileTemplate: jest.fn().mockReturnValue(baseProfile),
      registerEntityEditor: jest.fn(),
      onDidChangeSelector: jest.fn(
        () => (listener: (value: any) => unknown) => {
          subscriptions.push(listener)
          return disposable
        },
      ),
    }

    await widget.initialize({
      instanceId: 'validation-test-editor',
      entityId: './',
    })
    widget.updateProfileWithEntitySchemas.mockClear()

    await subscriptions[0](crateWithAuthor)

    expect(widget.updateProfileWithEntitySchemas).toHaveBeenCalledWith(
      baseProfile,
      './',
      'always',
      'full',
    )
  })

  it('publishes an empty targeted result when the validator callback fails', async () => {
    const widget = new RoCrateEditorWidget() as any
    widget.localCrate = crateWithFileId('dino.jpg')
    widget.baseProfile = { classes: {} }
    widget.appStateService = { roCrate: widget.localCrate }
    widget.schemaValidator = {
      validateEntitiesTargeted: jest.fn().mockRejectedValue(new Error('validator failed')),
    }
    widget.publishValidationErrors = jest.fn()
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      await widget.validateTargetedEntitiesNow(['./'])
    } finally {
      warnSpy.mockRestore()
    }

    expect(widget.publishValidationErrors).toHaveBeenCalledWith([])
  })
})

describe('RoCrateEditorWidget profile changes', () => {
  it.each([
    ['a linked entity', 'Person', true],
    ['a Dataset', 'Dataset', false],
    ['a File', 'File', false],
  ])('chooses the correct fallback profile for %s', async (_label, entityType, useComplete) => {
    const baseProfile = { classes: { Base: { inputs: [] } } }
    const completeProfile = { classes: { Person: { inputs: [] } } }
    const widget = new RoCrateEditorWidget() as any
    widget.localCrate = {
      '@graph': [{ '@id': '#entity', '@type': entityType, name: 'Example' }],
    }
    widget.localCompleteProfile = completeProfile
    widget.appStateService = { profileList: [] }
    widget.update = jest.fn()

    await widget.updateProfileWithEntitySchemas(baseProfile, '#entity')

    expect(widget.localProfile).toEqual(useComplete ? completeProfile : baseProfile)
    expect(widget.localProfile).not.toBe(useComplete ? completeProfile : baseProfile)
  })

  it('resets the refresh guard after profile merging rejects', async () => {
    const profileUrl = 'https://example.test/profile'
    const baseProfile = { classes: {} }
    const mergedProfile = { classes: { Person: { inputs: [] } } }
    const widget = new RoCrateEditorWidget() as any
    widget.localCrate = {
      '@graph': [{
        '@id': '#person',
        '@type': 'Person',
        name: 'Ada Example',
        conformsTo: profileUrl,
      }],
    }
    widget.appStateService = {
      roCrate: widget.localCrate,
      profileList: [{ id: profileUrl, content: { classes: {} } }],
    }
    widget.profileManagerService = {
      getMergedProfileForClass: jest.fn()
        .mockRejectedValueOnce(new Error('merge failed'))
        .mockResolvedValueOnce(mergedProfile),
    }
    widget.updateEntityConformsTo = jest.fn()
    widget.update = jest.fn()

    await expect(
      widget.updateProfileWithEntitySchemas(baseProfile, '#person'),
    ).rejects.toThrow('merge failed')
    expect(widget.isRefreshingProfile).toBe(false)

    await widget.updateProfileWithEntitySchemas(baseProfile, '#person')
    expect(widget.localProfile).toBe(mergedProfile)
    expect(widget.isRefreshingProfile).toBe(false)
  })
})

describe('RoCrateEditorWidget validation navigation', () => {
  it('publishes distinct field-scroll requests and ignores incomplete targets', () => {
    const widget = new RoCrateEditorWidget() as any
    widget.update = jest.fn()

    widget.scrollToValidationField('', 'name')
    widget.scrollToValidationField('./', '')
    expect(widget.update).not.toHaveBeenCalled()

    widget.scrollToValidationField('./', 'name')
    const firstRequest = widget.validationFieldScrollRequest
    widget.scrollToValidationField('./', 'name')

    expect(firstRequest).toEqual({ entityId: './', fieldName: 'name', nonce: 1 })
    expect(widget.validationFieldScrollRequest).toEqual({
      entityId: './',
      fieldName: 'name',
      nonce: 2,
    })
    expect(widget.update).toHaveBeenCalledTimes(2)
  })
})
