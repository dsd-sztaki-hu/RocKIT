// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import type { Navigatable } from '@theia/core/lib/browser'
import { ConfirmDialog } from '@theia/core/lib/browser/dialogs'
import type { SaveOptions } from '@theia/core/lib/browser/saveable'
import { SaveReason, setDirty } from '@theia/core/lib/browser/saveable'
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget'
import { CommandService, MessageService } from '@theia/core/lib/common'
import { nls } from '@theia/core/lib/common/nls'
import { Emitter } from '@theia/core/lib/common/event'
import URI from '@theia/core/lib/common/uri'
import { FileService } from '@theia/filesystem/lib/browser/file-service'
import { WorkspaceCommands, WorkspaceService } from '@theia/workspace/lib/browser'
import {
  MetadataProfileManager,
  SchemaValidator,
  SchemaValidatorManager,
  type ValidationError,
  writeUtf8TextFile,
} from 'rockit-common/lib/browser'
import { inject, injectable } from 'inversify'
import * as React from 'react'

import { Message } from '@lumino/messaging'
import type { Disposable } from '@theia/core'
import { AppStateService } from 'app-state/lib/browser/state/app-state-service'
import { detectRoCrateStructuralErrors } from 'app-state/lib/common/ro-crate-structural-errors'
import { RoCrateHistoryService } from 'app-state/lib/browser/state/ro-crate-history-service'
import { RoCrateMissingNamesDialog } from 'app-state/lib/browser/state/ro-crate-missing-names-dialog'
import { LoadMaskService } from 'rockit-loadmask/lib/browser/loadmask-service'
import { RoCratePersistenceService } from 'save-ro-crate/lib/browser/ro-crate-persistence-service'
import {
  findMissingRoCrateEntityNames,
  repairMissingRoCrateEntityNames,
} from 'rockit-common/lib/common/ro-crate-entity-name'
import {
  RO_CRATE_APPROVAL_FILE,
  RO_CRATE_APPROVAL_FILE_NAME,
  type RoCrateApprovalFile,
} from 'app-state/lib/browser/state/ro-crate-approval'

import { GlobalEntityLibraryService } from 'global-entity-library/lib/browser/global-entity-library-service'
import { RecrateCrateBuilderWrapper } from './recrate-wrapper'

interface RoCrateEditorWidgetOptions {
  instanceId?: string
  entityId?: string
}

class RemoveProfileConfirmDialog extends ConfirmDialog {
  protected override appendAcceptButton(text?: string): HTMLButtonElement {
    const button = super.appendAcceptButton(text)
    button.classList.add('ro-crate-remove-profile-confirm')
    return button
  }
}

type NavigationEntity = { ['@id']?: string } & Record<string, unknown>
type ProfileValidationMode = 'none' | 'always'
type ProfileValidationScope = 'full' | 'targeted'

type EntityOverviewDropPayload = {
  entityId?: string
  entityName?: string
  entityTypes?: string[]
  source?: 'entities-overview'
}

@injectable()
export class RoCrateEditorWidget extends ReactWidget implements Navigatable {
  static readonly ID = 'rocrate-editor-widget'

  @inject(MetadataProfileManager)
  protected readonly profileManagerService: MetadataProfileManager

  @inject(SchemaValidatorManager)
  protected readonly schemaValidator: SchemaValidator

  protected instanceId: string = ''
  protected assignedEntityId?: string

  @inject(AppStateService)
  protected readonly appStateService: AppStateService

  @inject(RoCrateHistoryService)
  protected readonly roCrateHistoryService: RoCrateHistoryService

  @inject(LoadMaskService)
  protected readonly loadMaskService: LoadMaskService

  @inject(CommandService)
  protected readonly commandService: CommandService

  @inject(MessageService)
  protected readonly messageService: MessageService

  @inject(FileService)
  protected readonly fileService: FileService

  @inject(WorkspaceService)
  protected readonly workspaceService: WorkspaceService

  @inject(RoCratePersistenceService)
  protected readonly persistenceService: RoCratePersistenceService

  @inject(GlobalEntityLibraryService)
  protected readonly globalEntityLibraryService: GlobalEntityLibraryService

  protected readonly onDirtyChangedEmitter = new Emitter<void>()
  protected readonly onContentChangedEmitter = new Emitter<void>()
  protected dirtyState = false
  protected persistPromise?: Promise<void>

  protected crateSubscription?: Disposable
  protected dirtySubscription?: Disposable
  protected approvalSubscription?: Disposable
  protected structuralErrorsSubscription?: Disposable
  protected completeProfileSubscription?: Disposable
  protected profileListSubscription?: Disposable
  protected eirceiaSubscription?: Disposable
  protected schemasSubscription?: Disposable

    protected localCrate: Record<string, any> | undefined
    protected localRoCrateApproval: RoCrateApprovalFile | undefined
    protected localProfile: Record<string, any> | undefined
    protected baseProfile: Record<string, any> | undefined
    protected localCompleteProfile: Record<string, any> | undefined
    protected localSelectedEntityId: string | undefined
    protected recrateReloadRevision = 0
    protected isRefreshingProfile = false
    protected pendingSchemasRefresh = false
    protected pendingSchemasRefreshBaseProfile?: Record<string, any>
    protected pendingSchemasRefreshEntityId?: string
    protected pendingSchemasRefreshValidationMode: ProfileValidationMode = 'none'
    protected pendingSchemasRefreshValidationScope: ProfileValidationScope = 'full'
    protected nextProfileListValidationScope: ProfileValidationScope = 'full'
    protected profileRevision = 0
    protected lastSeenNonMissingProfileCount = 0
    protected lastFocusedElement?: HTMLElement
    protected lastSelectionStart?: number
    protected lastSelectionEnd?: number

    protected lastAppliedEntityId?: string
    protected lastAppliedCrate: Record<string, any> | undefined
    protected lastAppliedProfileList: Record<string, any> | undefined
    protected lastAppliedConformsTo: string[] = []
    protected readonly fallbackProfileCloneCache = new WeakMap<object, Record<string, any>>()

  protected baselineEntityId?: string
  protected baselineEntitySnapshot?: string

    protected validationTimer?: ReturnType<typeof setTimeout>
    protected backgroundValidationTimer?: ReturnType<typeof setTimeout>
    protected validationRun = 0
    protected lastValidationErrorSignature = ''
    protected validationFieldScrollRequest?: {
        entityId: string
        fieldName: string
        nonce: number
    }
    protected validationFieldScrollNonce = 0

    protected buildValidationErrorKey(error: ValidationError): string {
        return [
            error.entityId ?? '',
            error.entityType ?? '',
            error.fieldName ?? '',
            error.fieldLabel ?? '',
            error.errorCode ?? '',
            error.error ?? '',
            error.path ?? '',
        ].join('|')
    }

    protected updateValidationSignatureHash(hash: number, key: string): number {
        let next = hash
        for (let index = 0; index < key.length; index += 1) {
            next ^= key.charCodeAt(index)
            next = Math.imul(next, 16777619)
        }
        return next >>> 0
    }

    protected normalizeValidationErrorsWithSignature(
        errors: ValidationError[] | undefined,
    ): { errors: ValidationError[]; signature: string } {
        if (!errors || errors.length === 0) {
            return { errors: [], signature: '' }
        }

        const seen = new Set<string>()
        const result: ValidationError[] = []
        let hash = 2166136261
        let firstKey = ''
        let lastKey = ''

        for (const error of errors) {
            if (!error) {
                continue
            }
            const key = this.buildValidationErrorKey(error)

      if (seen.has(key)) {
        continue
      }

            seen.add(key)
            result.push(error)
            hash = this.updateValidationSignatureHash(hash, key)
            if (!firstKey) {
                firstKey = key
            }
            lastKey = key
        }

        return {
            errors: result,
            signature: `${result.length}:${hash.toString(36)}:${firstKey}:${lastKey}`,
        }
    }

    protected publishValidationErrors(errors: ValidationError[] | undefined): void {
        const normalized = this.normalizeValidationErrorsWithSignature(errors)
        const signature = normalized.signature
        if (signature === this.lastValidationErrorSignature) {
            return
        }
        this.lastValidationErrorSignature = signature
        this.appStateService.validationErrors = normalized.errors
    }

  protected clearBackgroundValidationTimer(): void {
    if (this.backgroundValidationTimer) {
      clearTimeout(this.backgroundValidationTimer)
      this.backgroundValidationTimer = undefined
    }
  }

  protected scheduleBackgroundFullValidation(run: number): void {
    this.clearBackgroundValidationTimer()
    this.backgroundValidationTimer = setTimeout(() => {
      this.backgroundValidationTimer = undefined
      const idle: any = (globalThis as any).requestIdleCallback
      if (typeof idle === 'function') {
        idle(
          () => {
            void this.runBackgroundFullValidation(run)
          },
          { timeout: 2000 },
        )
        return
      }
      void this.runBackgroundFullValidation(run)
    }, 250)
  }

  protected async runBackgroundFullValidation(run: number): Promise<void> {
    if (run !== this.validationRun) {
      return
    }

    const validatorWithFull = this.schemaValidator as any
    if (typeof validatorWithFull.validateEntitiesFull !== 'function') {
      return
    }

    const crate = this.localCrate ?? this.appStateService.roCrate
    const baseProfile = this.baseProfile
    if (!crate || !Array.isArray(crate['@graph']) || !baseProfile) {
      return
    }

    const loadMask = this.loadMaskService.show({
      message: nls.localize('rockit/roCrateEditor/validating', 'Validating RO-Crate…'),
    })
    try {
      const fullErrors: ValidationError[] | undefined =
        await validatorWithFull.validateEntitiesFull(crate, baseProfile)
      if (run !== this.validationRun) {
        return
      }
      this.publishValidationErrors(fullErrors)
    } catch (error: any) {
      if (error?.name === 'AbortError') {
        return
      }
      console.warn('RoCrateEditorWidget: background full validation failed', error)
    } finally {
      loadMask.dispose()
    }
  }

  protected async validateCurrentCrate(): Promise<void> {
    const run = ++this.validationRun

    this.clearBackgroundValidationTimer()

    if (this.validationTimer) {
      clearTimeout(this.validationTimer)
    }

    this.validationTimer = setTimeout(() => {
      this.validationTimer = undefined

      const idle: any = (globalThis as any).requestIdleCallback
      if (typeof idle === 'function') {
        idle(
          () => {
            void this.performCrateValidation(run)
          },
          { timeout: 1500 },
        )
        return
      }

            void this.performCrateValidation(run)
        }, 500)
    }

    protected async validateTargetedEntitiesNow(entityIds: string[]): Promise<void> {
        const run = ++this.validationRun

        this.clearBackgroundValidationTimer()

        if (this.validationTimer) {
            clearTimeout(this.validationTimer)
            this.validationTimer = undefined
        }

        const crate = this.localCrate ?? this.appStateService.roCrate
        const baseProfile = this.baseProfile

        if (!crate || !Array.isArray(crate['@graph']) || !baseProfile) {
            if (run === this.validationRun) {
                this.publishValidationErrors([])
            }
            return
        }

        let validationErrors: ValidationError[] | undefined
        try {
            const targetedValidator = this.schemaValidator as any
            if (typeof targetedValidator.validateEntitiesTargeted === 'function') {
                validationErrors = await targetedValidator.validateEntitiesTargeted(
                    crate,
                    baseProfile,
                    entityIds,
                )
            } else {
                const invalidateEntities = targetedValidator.invalidateEntities
                if (typeof invalidateEntities === 'function') {
                    invalidateEntities.call(this.schemaValidator, entityIds)
                }
                validationErrors = await this.schemaValidator.validateEntities(crate, baseProfile)
            }
        } catch (error: any) {
            if (error?.name === 'AbortError') {
                return
            }
            console.warn('RoCrateEditorWidget: targeted validation failed', error)
            validationErrors = []
        }

        if (run !== this.validationRun) {
            return
        }

        this.publishValidationErrors(validationErrors)
    }

  protected async performCrateValidation(run: number): Promise<void> {
    const crate = this.localCrate ?? this.appStateService.roCrate
    const baseProfile = this.baseProfile

    if (!crate || !Array.isArray(crate['@graph']) || !baseProfile) {
      if (run === this.validationRun) {
        this.publishValidationErrors([])
      }
      return
    }

    const loadMask = this.loadMaskService.show({
      message: nls.localize('rockit/roCrateEditor/validating', 'Validating RO-Crate…'),
    })
    try {
      let validationErrors: ValidationError[] | undefined
      try {
        validationErrors = await this.schemaValidator.validateEntities(crate, baseProfile)
      } catch (error: any) {
        if (error?.name === 'AbortError') {
          return
        }
        console.warn('RoCrateEditorWidget: validation failed', error)
        validationErrors = []
      }

      if (run !== this.validationRun) {
        return
      }

      this.publishValidationErrors(validationErrors)

      const validatorWithMode = this.schemaValidator as any
      const mode =
        typeof validatorWithMode.getLastRunMode === 'function'
          ? validatorWithMode.getLastRunMode()
          : undefined

      if (mode === 'incremental') {
        this.scheduleBackgroundFullValidation(run)
      } else {
        this.clearBackgroundValidationTimer()
      }
    } finally {
      loadMask.dispose()
    }
  }

  constructor() {
    super()
    this.addClass('rocrate-editor')
    this.title.closable = true
    this.title.iconClass = 'fa fa-pencil-square-o'
    this.node.tabIndex = 0
  }

  protected onAfterAttach(msg: Message): void {
    super.onAfterAttach(msg)
    this.node.addEventListener('focusin', this.handleFocusIn, true)
  }

  protected handleFocusIn = (e: Event): void => {
    const t = e.target as any
    this.lastFocusedElement = t as HTMLElement
    if (t && typeof t.selectionStart === 'number' && typeof t.selectionEnd === 'number') {
      this.lastSelectionStart = t.selectionStart
      this.lastSelectionEnd = t.selectionEnd
    }
  }

  protected async onActivateRequest(msg: Message): Promise<void> {
    super.onActivateRequest(msg)
    if (this.node && typeof (this.node as any).focus === 'function') {
      ;(this.node as any).focus()
    }
    if (this.lastFocusedElement && this.node.contains(this.lastFocusedElement)) {
      const el: any = this.lastFocusedElement
      if (el && typeof el.focus === 'function') {
        el.focus()
        if (
          typeof this.lastSelectionStart === 'number' &&
          typeof this.lastSelectionEnd === 'number' &&
          typeof el.setSelectionRange === 'function'
        ) {
          try {
            el.setSelectionRange(this.lastSelectionStart, this.lastSelectionEnd)
          } catch {}
        }
      }
    }
  }

  async initialize(options: RoCrateEditorWidgetOptions = {}): Promise<void> {
    this.instanceId =
      options.instanceId ??
      `${RoCrateEditorWidget.ID}:${Math.random().toString(36).substring(2)}`

    this.id = this.instanceId

    try {
      const mapping = this.appStateService.EIRCEIA
      const storedEntityId = mapping && this.id in mapping ? mapping[this.id] : undefined
      const trimmed = typeof storedEntityId === 'string' ? storedEntityId.trim() : ''

      if (trimmed) {
        this.localSelectedEntityId = trimmed
      }
    } catch (error) {
      console.error('RoCrateEditorWidget: failed to read entityId from app-state', {
        widget: this.id,
        error,
      })
    }

        this.localCrate = this.appStateService.roCrate
        this.localRoCrateApproval = this.appStateService.roCrateApproval as
            | RoCrateApprovalFile
            | undefined
        this.localCompleteProfile = this.appStateService.completeProfile
        this.baseProfile = this.appStateService.getInitialProfileTemplate()
        this.localProfile = this.baseProfile
            ? JSON.parse(JSON.stringify(this.baseProfile))
            : this.baseProfile
        if (this.baseProfile && this.localProfile) {
            this.fallbackProfileCloneCache.set(this.baseProfile, this.localProfile)
        }
        this.setDirtyState(Boolean(this.appStateService.dirty))
        this.lastSeenNonMissingProfileCount = Array.isArray(this.appStateService.profileList)
            ? this.appStateService.profileList.filter(
                (p: any) => (p as any)?.flag !== 'missing',
            ).length
            : 0

        this.crateSubscription = this.appStateService.onDidChangeSelector((s) => s.roCrate)(
            async (crate) => {
                this.localCrate = crate
                this.ensureEntityBaselineInitialized(crate)
                const selectorContext = this.appStateService.schemaSelectorContext
                if (selectorContext?.widgetId === this.id) {
                    this.updateDirtyStateForCurrentEntity(crate)
                }
                this.updateTitleLabel()
                if (!crate) {
                    this.localRoCrateApproval = undefined
                    this.update()
                    return
                }
                let entityId = this.getActiveEntityId()
                if (!entityId) {
                    return
                }
                if (!this.entityExistsInCrate(crate, entityId)) {
                    const fallbackEntityId = this.resolveNavigableEntityId(crate)
                    if (!fallbackEntityId) {
                        this.close()
                        return
                    }
                    this.assignEntity(fallbackEntityId)
                    entityId = fallbackEntityId
                }
                // A Recrate save can mutate entities other than the one currently
                // displayed (for example, creating an Author while editing the
                // root Dataset). Let the validator diff the complete graph so new
                // and changed linked entities are included in this run.
                this.nextProfileListValidationScope = 'full'
                await this.updateProfileWithEntitySchemas(this.baseProfile!, entityId, 'always', 'full')
            },
        )

      this.dirtySubscription = this.appStateService.onDidChangeSelector(
          (s) => s.dirty,
      )((dirty) => {
          this.setDirtyState(Boolean(dirty))
      })

      this.approvalSubscription = this.appStateService.onDidChangeSelector(
          (s) => s.roCrateApproval,
      )((approval) => {
          this.handleRoCrateApprovalStateChange(
              approval as RoCrateApprovalFile | undefined,
          )
          const isDirty = this.appStateService.isRoCrateDirty(this.appStateService.roCrate)
          this.appStateService.dirty = isDirty
          this.setDirtyState(isDirty)
      })

      this.structuralErrorsSubscription = this.appStateService.onDidChangeSelector(
          (s) => s.roCrateStructuralErrors,
      )(() => {
          this.update()
      })

    this.completeProfileSubscription = this.appStateService.onDidChangeSelector(
      (s) => s.completeProfile,
    )((profile) => {
      this.localCompleteProfile = profile
      this.updateTitleLabel()

      if (!this.baseProfile || !this.localCrate) {
        this.update()
        return
      }
      const entityId = this.getActiveEntityId()
      if (!entityId) {
        this.update()
        return
      }

            this.lastAppliedEntityId = undefined
            void this.updateProfileWithEntitySchemas(this.baseProfile, entityId, 'always')
        })

    this.profileListSubscription = this.appStateService.onDidChangeSelector(
      (s) => s.profileList,
    )(async (profileList) => {
      const nextList = Array.isArray(profileList) ? profileList : []
      const nextNonMissingCount = nextList.filter(
        (p: any) => (p as any)?.flag !== 'missing',
      ).length
      const isAddingProfile = nextNonMissingCount > this.lastSeenNonMissingProfileCount
      this.lastSeenNonMissingProfileCount = nextNonMissingCount

      if (isAddingProfile) {
        this.messageService.info(
          nls.localize('rockit/roCrateEditor/addingProfile', 'Adding profile…'),
          { timeout: 10000 },
        )
      }

            if (this.isRefreshingProfile) {
                this.pendingSchemasRefresh = true
                this.pendingSchemasRefreshValidationMode = 'always'
                this.pendingSchemasRefreshValidationScope = this.nextProfileListValidationScope
                this.nextProfileListValidationScope = 'full'
                return
            }
            if (!this.baseProfile || !this.localCrate) {
                return
            }
            const entityId = this.getActiveEntityId()
            if (!entityId) {
                return
            }

            try {
                const validationScope = this.nextProfileListValidationScope
                this.nextProfileListValidationScope = 'full'
                await this.updateProfileWithEntitySchemas(
                    this.baseProfile,
                    entityId,
                    'always',
                    validationScope,
                )
                if (isAddingProfile) {
                    this.messageService.info(
                      nls.localize('rockit/roCrateEditor/profileAdded', 'Profile added.'),
                      { timeout: 5000 },
                    )
                }
            } catch (error) {
                if (isAddingProfile) {
                    this.messageService.error(
                      nls.localize(
                        'rockit/roCrateEditor/addProfileFailed',
                        'Failed to add profile.',
                      ),
                      { timeout: 7000 },
                    )
                }
                throw error
            }
        })

    this.eirceiaSubscription = this.appStateService.onDidChangeSelector((s) => s.EIRCEIA)(
      async (mapping) => {
        const storedEntityId = mapping?.[this.id]
        const trimmed = typeof storedEntityId === 'string' ? storedEntityId.trim() : ''
        if (!trimmed) {
          return
        }

        if (trimmed === this.assignedEntityId) {
          if (this.localSelectedEntityId !== trimmed) {
            this.localSelectedEntityId = trimmed
            this.updateTitleLabel()
            this.update()
          }
          return
        }

        this.assignedEntityId = trimmed
        this.localSelectedEntityId = trimmed
        this.captureEntityBaseline(
          trimmed,
          this.localCrate ?? this.appStateService.roCrate,
        )
        this.updateTitleLabel()
        if (this.baseProfile && this.localCrate) {
          void this.updateProfileWithEntitySchemas(this.baseProfile, trimmed, 'none')
        } else {
          this.update()
        }
      },
    )

    this.schemasSubscription = this.profileManagerService.onDidChangeProfiles(async () => {
      if (this.isRefreshingProfile) {
        this.pendingSchemasRefresh = true
        this.pendingSchemasRefreshValidationMode = 'always'
        return
      }
      if (!this.baseProfile || !this.localCrate) {
        return
      }
      const entityId = this.getActiveEntityId()
      if (!entityId) {
        return
      }
      await this.updateProfileWithEntitySchemas(this.baseProfile, entityId, 'always')
    })

    const initialEntity = this.resolveInitialEntityId(options.entityId)
    this.assignEntity(initialEntity)

    if (this.baseProfile && this.localCrate && Array.isArray(this.localCrate['@graph'])) {
      const entityId = this.getActiveEntityId()
      if (entityId) {
        await this.updateProfileWithEntitySchemas(this.baseProfile, entityId, 'none')
      }
    }

    await this.validateCurrentCrate()
  }

  protected handleSaveCrate = async (
    saveData: any,
    label = nls.localize('rockit/roCrateEditor/editHistory', 'Edit RO-Crate'),
  ) => {
    if (this.appStateService.roCrateStructuralErrors?.length > 0) {
      this.messageService.warn('Repair RO-Crate structural errors before editing.')
      return
    }
    let crate = saveData && (saveData as any).crate ? (saveData as any).crate : saveData
    const missingNames = findMissingRoCrateEntityNames(crate)
    if (missingNames.length > 0) {
      // When saving with Enter, let the originating key event finish before
      // attaching the dialog. Otherwise that same Enter can immediately
      // activate the dialog's default action.
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      const shouldGenerate = await new RoCrateMissingNamesDialog(missingNames).open()
      if (shouldGenerate !== true) {
        await this.commandService.executeCommand(WorkspaceCommands.CLOSE.id)
        return
      }
      crate = repairMissingRoCrateEntityNames(crate, missingNames)
    }

    const savedEntityId =
      typeof (saveData as any)?.entityId === 'string'
        ? (saveData as any).entityId.trim()
        : ''

    // Recrate can restore or remove the entity currently being reviewed while
    // its save callback still carries that entity's stale id. Select a target
    // that exists in the exported graph before publishing the crate; state
    // subscribers run synchronously and must never observe that stale id.
    const navigableEntityId = this.resolveNavigableEntityId(
      crate,
      savedEntityId,
      this.getActiveEntityId(),
    )
    if (navigableEntityId && navigableEntityId !== this.getActiveEntityId()) {
      this.assignedEntityId = navigableEntityId
      this.localSelectedEntityId = navigableEntityId
      if (this.id) {
        this.appStateService.registerEntityEditor(this.id, navigableEntityId)
      }
      this.updateTitleLabel()
    }

    const currentCrate = this.appStateService.roCrate
    const hasCrateChanged = !this.areCratesEquivalent(currentCrate, crate)

    if (hasCrateChanged) {
      this.roCrateHistoryService.applyRoCrateChange(crate, { label })
      this.appStateService.roCrate = crate
      this.localCrate = crate
    } else {
      this.localCrate = crate
    }

    this.updateDirtyStateForCurrentEntity(crate)

    const profileEntityId = this.getActiveEntityId()
    if (this.baseProfile && profileEntityId) {
      await this.updateProfileWithEntitySchemas(this.baseProfile, profileEntityId, 'none')
    }

    await this.validateCurrentCrate()

    // Recrate mutations update and save the whole RO-Crate, not just the
    // currently displayed entity. An @id rejection changes the active entity
    // id, which makes the per-entity baseline logic above capture the restored
    // entity as a new clean baseline. Reconcile the widget Saveable state with
    // the persisted crate snapshot so the restored metadata still requires a
    // real disk save.
    const isDirty = this.appStateService.isRoCrateDirty(crate)
    this.appStateService.dirty = isDirty
    this.setDirtyState(isDirty)

    if (hasCrateChanged) {
      this.onContentChangedEmitter.fire()
    }

    this.update()
  }

    protected handleSaveRoCrateApproval = async (saveData: any) => {
        const approval = (saveData as any)?.roCrateApproval as RoCrateApprovalFile | undefined
        const decision = (saveData as any)?.decision
        const shouldMergeWithCrateChange =
            decision === 'reject' || decision === 'manual-edit'
        const label = this.getRoCrateApprovalHistoryLabel(decision)

        this.localRoCrateApproval = approval
        this.roCrateHistoryService.applyRoCrateApprovalChange(approval, {
            label,
            mergeWithPrevious: shouldMergeWithCrateChange,
            mergeWithNext: shouldMergeWithCrateChange,
        })
        // Accepting an AI suggestion only resolves its review state; the
        // suggested crate content is already on disk. Persist the approval
        // sidecar immediately so the decision survives a restart without a
        // separate RO-Crate save. Reject/manual-edit still change the crate,
        // so they stay dirty until the crate and sidecar are saved together.
        if (decision === 'accept') {
            try {
                await this.writeRoCrateApprovalFile(approval)
                this.appStateService.markRoCrateApprovalSaved(approval)
            } catch (error) {
                console.warn('Failed to persist RO-Crate approval sidecar:', error)
            }
        }
        const isDirty = this.appStateService.isRoCrateDirty(this.appStateService.roCrate)
        this.appStateService.dirty = isDirty
        this.setDirtyState(isDirty)
        this.onContentChangedEmitter.fire()
        this.update()
    }

    protected handleRoCrateApprovalStateChange(
        approval: RoCrateApprovalFile | undefined,
    ): void {
        this.localRoCrateApproval = approval
        // State changes can be caused by loading a workspace and are observed
        // by every open editor widget. Writing here creates duplicate/racing
        // Drive saves. Approval decisions stay in memory until a normal
        // RO-Crate save persists the current sidecar once.
        this.update()
    }

    protected handleRecrateWarning = (warningData: any): void => {
        const warnings = warningData?.warnings ?? warningData
        if (!warnings || typeof warnings !== 'object') {
            return
        }

        const messages = Object.values(warnings)
            .filter((warning): warning is { messages: unknown[] } =>
                Boolean(
                    warning &&
                    typeof warning === 'object' &&
                    Array.isArray((warning as { messages?: unknown }).messages),
                ),
            )
            .flatMap((warning) => warning.messages)
            .filter((message): message is string =>
                typeof message === 'string' && message.trim().length > 0,
            )

        for (const message of [...new Set(messages)]) {
            this.messageService.warn(message, { timeout: 10000 })
        }
    }

    protected handleRecrateError = (errorData: any): void => {
      const initMessages = errorData?.errors?.init?.messages
      if (!Array.isArray(initMessages) || initMessages.length === 0) {
        return
      }
      const crate = this.localCrate ?? this.appStateService.roCrate
      const structuralErrors = detectRoCrateStructuralErrors(crate)
      if (structuralErrors.length > 0) {
        this.appStateService.roCrateStructuralErrors = structuralErrors
        this.appStateService.isROCrateInvalid = true
      }
    }

    protected getRoCrateApprovalHistoryLabel(decision: unknown): string {
        switch (decision) {
            case 'accept':
                return nls.localize(
                    'rockit/roCrateEditor/acceptAiHistory',
                    'Accept AI suggestion',
                )
            case 'reject':
                return nls.localize(
                    'rockit/roCrateEditor/rejectAiHistory',
                    'Reject AI suggestion',
                )
            case 'manual-edit':
                return nls.localize(
                    'rockit/roCrateEditor/editAiHistory',
                    'Edit AI suggestion',
                )
            default:
                return nls.localize(
                    'rockit/roCrateEditor/editApprovalHistory',
                    'Edit RO-Crate approval',
                )
        }
    }

    protected areCratesEquivalent(
        a: Record<string, any> | undefined,
        b: Record<string, any> | undefined,
    ): boolean {
        if (a === b) {
            return true
        }
        if (!a || !b) {
            return false
        }
        try {
            return (
                JSON.stringify(this.toStableComparableValue(a)) ===
                JSON.stringify(this.toStableComparableValue(b))
            )
        } catch {
            return false
        }
    }

  protected toStableComparableValue(value: unknown): unknown {
    if (Array.isArray(value)) {
      return value.map((entry) => this.toStableComparableValue(entry))
    }
    if (value && typeof value === 'object') {
      const obj = value as Record<string, unknown>
      const sortedKeys = Object.keys(obj).sort((left, right) => left.localeCompare(right))
      const normalized: Record<string, unknown> = {}
      for (const key of sortedKeys) {
        normalized[key] = this.toStableComparableValue(obj[key])
      }
      return normalized
    }
    return value
  }

  protected getActiveEntityId(): string | undefined {
    return this.assignedEntityId ?? this.localSelectedEntityId
  }

  protected entityExistsInCrate(
    crate: Record<string, any> | undefined,
    entityId: string,
  ): boolean {
    const graph = Array.isArray(crate?.['@graph']) ? crate['@graph'] : []
    return graph.some(
      (entry) => entry && typeof entry === 'object' && String(entry['@id']) === entityId,
    )
  }

  protected resolveNavigableEntityId(
    crate: Record<string, any> | undefined,
    ...preferredEntityIds: Array<string | undefined>
  ): string | undefined {
    const graph = Array.isArray(crate?.['@graph'])
      ? (crate['@graph'] as Record<string, any>[])
      : []
    const availableEntityIds = new Set(
      graph
        .map((entry) =>
          entry && typeof entry === 'object' && typeof entry['@id'] === 'string'
            ? entry['@id'].trim()
            : '',
        )
        .filter(Boolean),
    )

    for (const preferredEntityId of preferredEntityIds) {
      const candidate = typeof preferredEntityId === 'string'
        ? preferredEntityId.trim()
        : ''
      if (candidate && availableEntityIds.has(candidate)) {
        return candidate
      }
    }

    if (availableEntityIds.has('./')) {
      return './'
    }

    return availableEntityIds.values().next().value
  }

  protected resolveInitialEntityId(optionEntityId?: string): string {
    const fromState =
      typeof this.localSelectedEntityId === 'string'
        ? this.localSelectedEntityId.trim()
        : ''
    if (fromState) {
      return fromState
    }

    const fromOption = typeof optionEntityId === 'string' ? optionEntityId.trim() : ''
    if (fromOption) {
      return fromOption
    }

    return './'
  }

  protected handleNavigation = (entity: NavigationEntity): void => {
    const raw = entity?.['@id']
    const nextId = typeof raw === 'string' ? raw : ''
    if (!nextId) {
      return
    }
    if (nextId === this.assignedEntityId) {
      return
    }
    const widgetId = this.id
    if (!widgetId) {
      return
    }
    this.appStateService.registerEntityEditor(widgetId, nextId)
    this.assignedEntityId = nextId
    this.localSelectedEntityId = nextId
    this.captureEntityBaseline(nextId, this.localCrate ?? this.appStateService.roCrate)
    this.updateTitleLabel()
    if (this.baseProfile && this.localCrate) {
      void this.updateProfileWithEntitySchemas(this.baseProfile, nextId, 'none')
    } else {
      this.update()
    }
  }

  protected handleSetProfile = (profile: any) => {
    this.localProfile = profile
    this.profileRevision += 1
    this.update()
  }

  protected handleOpenSchemaManager = (requested: boolean) => {
    if (!requested || !this.id) {
      return
    }
    const entityId = this.assignedEntityId ?? this.localSelectedEntityId ?? './'

    this.appStateService.updateState({ openSchemaSelectorWindow: false })

    queueMicrotask(() => {
      this.appStateService.updateState({
        openSchemaSelectorWindow: true,
        schemaSelectorContext: { widgetId: this.id, entityId },
      })
    })
  }

  protected handleRemoveProfile = async (payload: any) => {
    const entityId = payload?.entityId ?? this.localSelectedEntityId
    const profileUrl = payload?.tab?.profileUrl

    if (!entityId || !profileUrl) {
      return
    }

    const confirmed = await new RemoveProfileConfirmDialog({
      title: nls.localize('rockit/roCrateEditor/removeProfileConfirmTitle', 'Remove profile?'),
      msg: nls.localize(
        'rockit/roCrateEditor/removeProfileConfirmMessage',
        'Removing this profile also removes its metadata values and may remove linked entities from the RO-Crate. You can restore the change with Undo. Continue?',
      ),
      ok: nls.localize('rockit/roCrateEditor/removeProfileConfirmButton', 'Remove profile'),
      cancel: nls.localize('rockit/common/cancel', 'Cancel'),
    }).open()
    if (!confirmed) {
      return
    }

    const loadMask = this.loadMaskService.show({
      message: nls.localize('rockit/roCrateEditor/removingSchema', 'Removing profile…'),
      delay: 0,
    })

    try {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      })

      const targetUrl = typeof profileUrl === 'string' ? profileUrl.trim() : ''
      const crate = this.appStateService.roCrate ?? this.localCrate
      if (!crate || !targetUrl) {
        return
      }
      const graph = Array.isArray(crate['@graph']) ? (crate['@graph'] as any[]) : []
      const index = graph.findIndex(
        (e) => e && typeof e === 'object' && String(e['@id']) === entityId,
      )
      if (index < 0) {
        return
      }

      const entity = { ...graph[index] }
      const value: any = entity.conformsTo
      const matches = (v: any) => {
        if (!v) return false
        if (typeof v === 'string') return v.trim() === targetUrl
        const idVal = (v as any)['@id'] ?? (v as any).id
        return typeof idVal === 'string' && idVal.trim() === targetUrl
      }

      let updatedConformsTo: any
      if (Array.isArray(value)) {
        updatedConformsTo = value.filter((v) => !matches(v))
      } else {
        updatedConformsTo = matches(value) ? undefined : value
      }

      if (
        !updatedConformsTo ||
        (Array.isArray(updatedConformsTo) && updatedConformsTo.length === 0)
      ) {
        delete (entity as any).conformsTo
      } else {
        ;(entity as any).conformsTo = updatedConformsTo
      }

      const updatedGraph = [...graph]
      updatedGraph[index] = entity
      const updatedCrate = JSON.parse(
        JSON.stringify({ ...crate, '@graph': updatedGraph }),
      )

      const schemaName = this.profileManagerService.nameWithoutMetadataSuffix(
        payload?.tab?.name,
      )
      const profile = this.localProfile
      await this.removeSchemaMetadata(
        updatedCrate,
        entityId,
        schemaName,
        profile,
        targetUrl,
      )
      await this.handleSaveCrate(
        updatedCrate,
        nls.localize('rockit/roCrateEditor/removeProfileHistory', 'Remove profile'),
      )

      this.messageService.info(
        nls.localize('rockit/roCrateEditor/profileRemoved', 'Profile removed.'),
        { timeout: 5000 },
      )
    } catch (error) {
      this.messageService.error(
        nls.localize(
          'rockit/roCrateEditor/removeProfileFailed',
          'Failed to remove profile.',
        ),
        { timeout: 7000 },
      )
      throw error
    } finally {
      loadMask.dispose()
    }
  }

    render(): React.ReactNode {
        let result: React.ReactNode

        if (this.appStateService.roCrateStructuralErrors.length > 0) {
            result = (
                <div style={{ padding: 24, color: 'var(--theia-descriptionForeground)' }}>
                    {nls.localize(
                        'rockit/roCrateEditor/structuralRepairRequired',
                        'Repair RO-Crate structural errors before editing metadata.',
                    )}
                </div>
            )
        } else if (!this.localCrate) {
            result = (
                <div
                    style={{
                        alignItems: 'center',
                        boxSizing: 'border-box',
                        color: 'var(--theia-descriptionForeground)',
                        display: 'flex',
                        height: '100%',
                        justifyContent: 'center',
                        minHeight: 0,
                        overflow: 'hidden',
                        padding: 24,
                        textAlign: 'center',
                    }}
                >
                    <div>
                        <div
                            style={{
                                color: 'var(--theia-foreground)',
                                fontSize: 16,
                                fontWeight: 600,
                                lineHeight: 1.4,
                            }}
                        >
                            {nls.localize(
                              'rockit/roCrateEditor/noMetadataTitle',
                              'No RO-Crate metadata found',
                            )}
                        </div>
                        <div
                            style={{
                                fontSize: 13,
                                lineHeight: 1.45,
                                marginTop: 8,
                            }}
                        >
                            {nls.localize(
                              'rockit/roCrateEditor/noMetadataDescription',
                              'ro-crate-metadata.json is missing from this workspace.',
                            )}
                        </div>
                    </div>
                </div>
            )
        } else {
            result = (
                <div
                    style={{
                        height: '100%',
                        minHeight: 0,
                        overflow: 'hidden',
                        padding: 10,
                        boxSizing: 'border-box',
                    }}
                >
                    <RecrateCrateBuilderWrapper
                        key={`recrate-reload-${this.recrateReloadRevision}`}
                        globalEntityLibraryService={this.globalEntityLibraryService}
                        crate={this.localCrate}
                        roCrateApproval={this.localRoCrateApproval}
                        profile={this.localProfile}
                        entityId={this.getActiveEntityId()}
                        scrollToFieldRequest={this.validationFieldScrollRequest}
                        instanceId={this.id}
                        stateScopeRevision={this.recrateReloadRevision}
                        onSaveCrate={this.handleSaveCrate}
                        onSaveRoCrateApproval={this.handleSaveRoCrateApproval}
                        onNavigation={this.handleNavigation}
                        onWarning={this.handleRecrateWarning}
                        onError={this.handleRecrateError}
                        onOpenSchemaManager={this.handleOpenSchemaManager}
                        onRemoveProfile={this.handleRemoveProfile}
                        onDropEntityToHasPart={this.handleDropEntityToHasPart}
                    />
                </div>
            )
        }

        return result
    }

  getResourceUri(): URI | undefined {
    if (!this.id) {
      return undefined
    }
    const entityId = this.assignedEntityId ?? './'
    const encodedWidgetId = encodeURIComponent(this.id)
    const encodedEntityId = encodeURIComponent(entityId)
    return new URI(`rocrate:/editor/${encodedWidgetId}/${encodedEntityId}`)
  }

  createMoveToUri(resourceUri: URI): URI | undefined {
    if (resourceUri.scheme === 'rocrate') {
      return resourceUri
    }
    return undefined
  }

  get dirty(): boolean {
    return this.dirtyState
  }

  get onDirtyChanged() {
    return this.onDirtyChangedEmitter.event
  }

  get onContentChanged() {
    return this.onContentChangedEmitter.event
  }

  async save(options?: SaveOptions): Promise<void> {
    if (this.appStateService.roCrateStructuralErrors?.length > 0) return
    try {
      await this.persistRoCrateToDisk()
    } catch (error) {
      const reasonLabel =
        options?.saveReason !== undefined ? SaveReason[options.saveReason] : 'manual'
      console.error(`Failed to save RO-Crate editor (${reasonLabel}):`, error)
    }
  }

  protected assignEntity(entityId: string): void {
    if (!this.id) {
      return
    }
    this.assignedEntityId = entityId
    this.localSelectedEntityId = entityId
    this.captureEntityBaseline(entityId, this.localCrate ?? this.appStateService.roCrate)
    this.appStateService.registerEntityEditor(this.id, entityId)
    this.updateTitleLabel()
  }

  protected ensureEntityBaselineInitialized(
    crate: Record<string, any> | undefined,
  ): void {
    const entityId = this.assignedEntityId ?? this.localSelectedEntityId
    if (!entityId) {
      return
    }
    if (this.baselineEntityId === entityId && this.baselineEntitySnapshot !== undefined) {
      return
    }
    this.captureEntityBaseline(entityId, crate)
  }

  protected captureEntityBaseline(
    entityId: string,
    crate: Record<string, any> | undefined,
  ): void {
    this.baselineEntityId = entityId
    this.baselineEntitySnapshot = this.serializeEntitySnapshot(entityId, crate)
    this.setDirtyState(Boolean(this.appStateService.dirty))
  }

  protected updateDirtyStateForCurrentEntity(
    crate: Record<string, any> | undefined,
  ): void {
    const entityId = this.assignedEntityId ?? this.localSelectedEntityId
    if (!entityId) {
      this.setDirtyState(Boolean(this.appStateService.dirty))
      return
    }
    if (this.baselineEntityId !== entityId) {
      this.captureEntityBaseline(entityId, crate)
      return
    }
    const currentSnapshot = this.serializeEntitySnapshot(entityId, crate)
    const isDirtyForEntity = currentSnapshot !== this.baselineEntitySnapshot
    this.setDirtyState(Boolean(this.appStateService.dirty) || isDirtyForEntity)
  }

  public resetDirtyStateAfterRoCrateReload(
    crate: Record<string, any> | undefined = this.appStateService.roCrate,
  ): void {
    this.localCrate = crate
    ++this.recrateReloadRevision
    const entityId = this.assignedEntityId ?? this.localSelectedEntityId
    if (entityId) {
      this.captureEntityBaseline(entityId, crate)
    } else {
      this.setDirtyState(Boolean(this.appStateService.dirty))
    }
    this.updateTitleLabel()
    this.update()
  }

  protected serializeEntitySnapshot(
    entityId: string,
    crate: Record<string, any> | undefined,
  ): string | undefined {
    if (!crate || !Array.isArray(crate['@graph'])) {
      return undefined
    }
    const entity = (crate['@graph'] as Record<string, unknown>[]).find(
      (entry) => entry && String(entry['@id']) === entityId,
    )
    if (!entity) {
      return undefined
    }
    try {
      return JSON.stringify(this.toStableEntityComparableValue(entity))
    } catch {
      return undefined
    }
  }

  protected toStableEntityComparableValue(value: unknown, parentKey?: string): unknown {
    if (parentKey === 'conformsTo') {
      const refs = this.normalizeReferenceArray(value)
      if (refs.length === 0) {
        return undefined
      }
      return refs.sort((a, b) => a['@id'].localeCompare(b['@id']))
    }

    if (Array.isArray(value)) {
      const normalized = value
        .map((entry) => this.toStableEntityComparableValue(entry, parentKey))
        .filter((entry) => entry !== undefined)

      if (
        parentKey === '@type' &&
        normalized.every((entry) => typeof entry === 'string')
      ) {
        return [...(normalized as string[])].sort((a, b) => a.localeCompare(b))
      }

      return normalized
    }

    if (value && typeof value === 'object') {
      const obj = value as Record<string, unknown>
      const sortedKeys = Object.keys(obj).sort((left, right) => left.localeCompare(right))
      const normalized: Record<string, unknown> = {}
      for (const key of sortedKeys) {
        const normalizedValue = this.toStableEntityComparableValue(obj[key], key)
        if (normalizedValue !== undefined) {
          normalized[key] = normalizedValue
        }
      }
      return normalized
    }

    return value
  }

  protected normalizeReferenceArray(value: unknown): Array<{ '@id': string }> {
    if (!value) {
      return []
    }
    const raw = Array.isArray(value) ? value : [value]
    const refs: Array<{ '@id': string }> = []
    const seen = new Set<string>()
    for (const entry of raw) {
      let id: string | undefined
      if (typeof entry === 'string') {
        const trimmed = entry.trim()
        id = trimmed || undefined
      } else if (entry && typeof entry === 'object') {
        const rawId = (entry as any)['@id'] ?? (entry as any).id
        if (typeof rawId === 'string') {
          const trimmed = rawId.trim()
          id = trimmed || undefined
        }
      }
      if (!id || seen.has(id)) {
        continue
      }
      seen.add(id)
      refs.push({ '@id': id })
    }
    return refs
  }

  protected updateTitleLabel(): void {
    const entityId = this.assignedEntityId ?? './'
    const entityDisplay = this.getEntityDisplayName(entityId)
    this.title.label = nls.localize(
      'rockit/roCrateEditor/tabTitle',
      'Metadata: {0}',
      entityDisplay,
    )
    this.updateOpenEditorsLabel()
  }

  protected getEntityDisplayName(entityId: string): string {
    if (entityId === './') {
      return './'
    }
    const rawGraph = this.localCrate?.['@graph']
    const graph = Array.isArray(rawGraph) ? (rawGraph as Record<string, any>[]) : []
    const entity = graph.find(
      (entry) => entry && typeof entry === 'object' && String(entry['@id']) === entityId,
    )
    if (entity) {
      const name = entity.name ?? entity.title ?? entity['@id']
      if (typeof name === 'string' && name.trim()) {
        return name.trim()
      }
    }
    return entityId
  }

  protected updateOpenEditorsLabel(): void {
    const entityId = this.assignedEntityId ?? './'
    const entityType = this.getEntityDisplayType(entityId)
    const entityDisplay = this.getEntityDisplayName(entityId)
    this.title.caption = `${entityType} - ${entityDisplay}`
  }

  protected getEntityDisplayType(entityId: string): string {
    const rawGraph = this.localCrate?.['@graph']
    const graph = Array.isArray(rawGraph) ? (rawGraph as Record<string, any>[]) : []
    const entity = graph.find(
      (entry) => entry && typeof entry === 'object' && String(entry['@id']) === entityId,
    )
    if (!entity) {
      return nls.localize('rockit/roCrateEditor/unknown', 'Unknown')
    }
    const typeLabels = this.getEntityTypeLabels(entity, this.localCompleteProfile)
    if (!typeLabels.length) {
      return nls.localize('rockit/roCrateEditor/unknown', 'Unknown')
    }
    return typeLabels[0]
  }

  protected getEntityTypeLabels(
    entity: Record<string, any>,
    profile?: Record<string, any>,
  ): string[] {
    const rawTypes = entity?.['@type']
    if (!rawTypes) {
      return [nls.localize('rockit/roCrateEditor/unknown', 'Unknown')]
    }
    const typeList = Array.isArray(rawTypes) ? rawTypes : [rawTypes]
    const filtered = this.stripCreativeWork(typeList.map((type) => String(type).trim()))
    return filtered.map((raw) => {
      const tail = raw.includes('/') ? raw.split('/').pop() || raw : raw
      const localized = profile?.localisation?.[tail] ?? profile?.classes?.[tail]?.label
      return localized?.trim() || this.formatTypeLabel(tail)
    })
  }

  protected stripCreativeWork(types: string[]): string[] {
    if (types.length <= 1) {
      return types
    }
    const filtered = types.filter((type) => {
      const value = String(type)
      return value !== 'CreativeWork' && !value.endsWith('/CreativeWork')
    })
    return filtered.length ? filtered : types
  }

  protected formatTypeLabel(rawType: string): string {
    const trimmed = rawType.trim()
    if (!trimmed) {
      return nls.localize('rockit/roCrateEditor/unknown', 'Unknown')
    }
    const tail = trimmed.includes('/') ? trimmed.split('/').pop() || trimmed : trimmed
    return tail.charAt(0).toUpperCase() + tail.slice(1)
  }

  protected computeConformsToIdsForSelectedEntity(entityId: string): string[] {
    const result = entityId ? this.extractConformsToIds(entityId) : []
    return result
  }

  protected extractConformsToIds(entityId: string): string[] {
    const rawGraph = this.localCrate?.['@graph']
    const graph = Array.isArray(rawGraph) ? (rawGraph as Record<string, any>[]) : []
    const entity = graph.find(
      (entry) => entry && typeof entry === 'object' && String(entry['@id']) === entityId,
    )
    const value: any = entity?.conformsTo
    const ids: string[] = []
    const pushId = (val: any) => {
      if (!val) return
      if (typeof val === 'string') {
        const t = val.trim()
        if (t) ids.push(t)
        return
      }
      if (typeof val === 'object') {
        const idVal = (val as any)['@id'] ?? (val as any).id
        if (typeof idVal === 'string') {
          const t = idVal.trim()
          if (t) ids.push(t)
        }
      }
    }
    if (Array.isArray(value)) {
      for (const v of value) pushId(v)
    } else {
      pushId(value)
    }
    const result = Array.from(new Set(ids))
    return result
  }

  protected getEntityTypeNames(entity: Record<string, any>): string[] {
    const rawTypes = entity?.['@type']
    const typeList = Array.isArray(rawTypes) ? rawTypes : [rawTypes]
    return typeList
      .map((type) => String(type ?? '').trim())
      .filter((type) => type.length > 0)
      .map((type) => {
        const tail = type.split(/[\/#]/).pop() || type
        return tail.toLowerCase()
      })
  }

  protected isFileOrDatasetEntity(entity: Record<string, any>): boolean {
    const typeNames = this.getEntityTypeNames(entity)
    return typeNames.includes('file') || typeNames.includes('dataset')
  }

  protected isDatasetEntity(entity: Record<string, any>): boolean {
    return this.getEntityTypeNames(entity).includes('dataset')
  }

  protected handleDropEntityToHasPart = async (
    payload: EntityOverviewDropPayload,
    destinationEntityId: string,
  ): Promise<void> => {
    const sourceEntityId =
      typeof payload?.entityId === 'string' ? payload.entityId.trim() : ''
    const targetEntityId =
      typeof destinationEntityId === 'string' ? destinationEntityId.trim() : ''

    if (!sourceEntityId || !targetEntityId) {
      throw new Error(nls.localize(
        'rockit/roCrateEditor/dropMissingEntityId',
        'Missing source or destination entity id for drop operation.',
      ))
    }

    if (sourceEntityId === targetEntityId) {
      throw new Error(nls.localize(
        'rockit/roCrateEditor/dropSelfLink',
        'Cannot link an entity to itself via hasPart.',
      ))
    }

    const crate = this.appStateService.roCrate ?? this.localCrate
    const graph = Array.isArray(crate?.['@graph'])
      ? (crate['@graph'] as Record<string, any>[])
      : []

    if (!crate || graph.length === 0) {
      throw new Error(nls.localize(
        'rockit/roCrateEditor/crateUnavailable',
        'RO-Crate is not available.',
      ))
    }

    const sourceEntity = graph.find((entry) => String(entry?.['@id']) === sourceEntityId)

    if (!sourceEntity || !this.isFileOrDatasetEntity(sourceEntity)) {
      throw new Error(nls.localize(
        'rockit/roCrateEditor/dropUnsupportedType',
        'Only File and Dataset entities can be dropped.',
      ))
    }

    const targetIndex = graph.findIndex(
      (entry) => String(entry?.['@id']) === targetEntityId,
    )

    if (targetIndex < 0) {
      throw new Error(nls.localize(
        'rockit/roCrateEditor/dropDestinationMissing',
        'Destination entity was not found in the current RO-Crate.',
      ))
    }

    const targetEntity = graph[targetIndex]

    if (!targetEntity || !this.isDatasetEntity(targetEntity)) {
      throw new Error(nls.localize(
        'rockit/roCrateEditor/dropTargetDataset',
        'Drop target must be a Dataset entity.',
      ))
    }

    const existingHasPart = this.normalizeReferenceArray(targetEntity.hasPart)

    if (existingHasPart.some((entry) => entry['@id'] === sourceEntityId)) {
      this.messageService.info(nls.localize(
        'rockit/roCrateEditor/alreadyLinked',
        'Entity is already linked in hasPart.',
      ), {
        timeout: 4000,
      })
      return
    }

    const updatedTargetEntity = {
      ...targetEntity,
      hasPart: [...existingHasPart, { '@id': sourceEntityId }],
    }

    const updatedGraph = [...graph]
    updatedGraph[targetIndex] = updatedTargetEntity

    const updatedCrate = {
      ...crate,
      '@graph': updatedGraph,
    }

    await this.handleSaveCrate(
      {
        crate: updatedCrate,
        entityId: targetEntityId,
      },
      nls.localize(
        'rockit/roCrateEditor/dropHistory',
        'Add hasPart via drag-and-drop',
      ),
    )

    const droppedName =
      typeof payload?.entityName === 'string' && payload.entityName.trim()
        ? payload.entityName.trim()
        : sourceEntityId

    this.messageService.info(nls.localize(
      'rockit/roCrateEditor/addedToHasPart',
      'Added "{0}" to hasPart.',
      droppedName,
    ), {
      timeout: 5000,
    })
  }

    protected isSameStringSet(a: string[], b: string[]): boolean {
        let result = true
        if (a.length !== b.length) {
            result = false
        } else {
            const setA = new Set(a)
            if (setA.size !== b.length) {
                result = false
            } else {
                for (const value of b) {
                    if (!setA.has(value)) {
                        result = false
                        break
                    }
                }
            }
        }
        return result
    }

    protected getFallbackProfileClone(profile: Record<string, any>): {
        profile: Record<string, any>
        cacheHit: boolean
    } {
        const cached = this.fallbackProfileCloneCache.get(profile)
        if (cached) {
            return { profile: cached, cacheHit: true }
        }

        const clone = JSON.parse(JSON.stringify(profile))
        this.fallbackProfileCloneCache.set(profile, clone)
        return { profile: clone, cacheHit: false }
    }

    protected async updateProfileWithEntitySchemas(
        baseProfile: Record<string, any>,
        entityId: string,
        validationMode: ProfileValidationMode = 'none',
        validationScope: ProfileValidationScope = 'full',
    ) {
        if (this.isRefreshingProfile) {
            this.pendingSchemasRefresh = true
            this.pendingSchemasRefreshBaseProfile = baseProfile
            this.pendingSchemasRefreshEntityId = entityId
            if (validationMode === 'always') {
                this.pendingSchemasRefreshValidationMode = 'always'
                this.pendingSchemasRefreshValidationScope = validationScope
            }
            return
        }

    this.isRefreshingProfile = true

    try {
      if (!this.localCrate || !Array.isArray(this.localCrate['@graph'])) {
        return
      }

            const entity = this.findEntity(this.localCrate, entityId)
            if (!entity) {
                return
            }
            const rawEntityType = entity?.['@type']
            const entityType = Array.isArray(rawEntityType)
                ? rawEntityType.find((type: any) => typeof type === 'string' && type.trim())
                : rawEntityType

      const profileList = this.appStateService.profileList
      const conformsTos = this.computeConformsToIdsForSelectedEntity(entityId)

      if (
        this.lastAppliedEntityId === entityId &&
        this.isSameStringSet(this.lastAppliedConformsTo, conformsTos) &&
        this.lastAppliedCrate === this.localCrate &&
        this.lastAppliedProfileList === profileList
      ) {
        this.update()
        return
      }

            if (!conformsTos || conformsTos.length === 0) {
                const fallbackProfile =
                    !this.isFileOrDatasetEntity(entity) && this.localCompleteProfile
                        ? this.localCompleteProfile
                        : baseProfile
                const fallbackResult = this.getFallbackProfileClone(fallbackProfile ?? baseProfile)
                const nextProfile = fallbackResult.profile
                const didProfileChange = this.localProfile !== nextProfile

        this.localProfile = nextProfile
        if (didProfileChange) {
          this.profileRevision += 1
        }

        this.lastAppliedEntityId = entityId
        this.lastAppliedConformsTo = []
        this.lastAppliedCrate = this.localCrate
        this.lastAppliedProfileList = profileList
        this.update()
        return
      }

      let updateProfile = JSON.parse(JSON.stringify(baseProfile))
      let didUpdateProfile = false
      let foundMatchingProfile = false

      for (const conformsToUrl of conformsTos) {
        const convertedContent = profileList?.find(
          (p: any) => (p?.id ?? '').trim() === conformsToUrl.trim(),
        )?.content

                if (convertedContent) {
                    foundMatchingProfile = true
                    if (this.localCrate) {
                        const targetedMerge = (this.profileManagerService as any)
                            .getMergedProfileForClass
                        const merged =
                            typeof targetedMerge === 'function' && typeof entityType === 'string'
                                ? await targetedMerge.call(
                                      this.profileManagerService,
                                      convertedContent,
                                      updateProfile,
                                      entityType,
                                      conformsToUrl,
                                  )
                                : await this.profileManagerService.getMergedProfile(
                                      this.localCrate,
                                      convertedContent,
                                      updateProfile,
                                      conformsToUrl,
                                  )
                        updateProfile = merged
                        didUpdateProfile = true
                        this.updateEntityConformsTo(entityId, conformsToUrl)
                    }
                } else {
                    const id = typeof conformsToUrl === 'string' ? conformsToUrl.trim() : ''
                    if (id) {
                        const hasEntry = Array.isArray(profileList)
                            ? profileList.some((p: any) => (p?.id ?? '').trim() === id)
                            : false

            if (!hasEntry) {
              const prev = Array.isArray(this.appStateService.profileList)
                ? this.appStateService.profileList
                : []
              this.appStateService.profileList = [
                ...prev,
                { id, content: undefined, flag: 'missing' } as any,
              ]
            }
          }
          console.warn(`No profile found in state for conformsTo URL: ${conformsToUrl}`)
        }
      }

      if (didUpdateProfile || !foundMatchingProfile) {
        this.localProfile = updateProfile
        if (didUpdateProfile) {
          this.profileRevision += 1
        }
      }

            this.lastAppliedEntityId = entityId
            this.lastAppliedConformsTo = conformsTos.slice()
            this.lastAppliedCrate = this.localCrate
            this.lastAppliedProfileList = profileList
            this.update()
        } finally {
            if (validationMode === 'always') {
                if (validationScope === 'targeted') {
                    await this.validateTargetedEntitiesNow([entityId])
                } else {
                    const invalidateEntities = (this.schemaValidator as any).invalidateEntities
                    if (typeof invalidateEntities === 'function') {
                        invalidateEntities.call(this.schemaValidator, [entityId])
                    }
                    await this.validateCurrentCrate()
                }
            }

      this.isRefreshingProfile = false

            if (this.pendingSchemasRefresh) {
                this.pendingSchemasRefresh = false
                const baseProfile = this.pendingSchemasRefreshBaseProfile ?? this.baseProfile
                const crate = this.localCrate
                const entityId =
                    this.pendingSchemasRefreshEntityId ??
                    this.assignedEntityId ??
                    this.localSelectedEntityId ??
                    './'
                const pendingValidationMode = this.pendingSchemasRefreshValidationMode
                const pendingValidationScope = this.pendingSchemasRefreshValidationScope

                this.pendingSchemasRefreshBaseProfile = undefined
                this.pendingSchemasRefreshEntityId = undefined
                this.pendingSchemasRefreshValidationMode = 'none'
                this.pendingSchemasRefreshValidationScope = 'full'

                if (baseProfile && crate) {
                    queueMicrotask(() => {
                        void this.updateProfileWithEntitySchemas(
                            baseProfile,
                            entityId,
                            pendingValidationMode,
                            pendingValidationScope,
                        )
                    })
                }
            }
        }
    }

  protected findEntity(crate: Record<string, any>, id: string) {
    const result = (crate['@graph'] as Record<string, any>[]).find(
      (entity) => entity['@id'] === id,
    )
    return result
  }

  protected updateEntityConformsTo(entityId: string, conformsToUrl: string) {
    const crate = this.appStateService.roCrate ?? this.localCrate
    if (!crate || !entityId || !conformsToUrl) {
      return
    }
    const entity = this.findEntity(crate, entityId)
    if (!entity) {
      return
    }

    const rawConformsTo = entity.conformsTo
    const conformsToField = Array.isArray(rawConformsTo)
      ? [...rawConformsTo]
      : rawConformsTo
        ? [rawConformsTo]
        : []

    const trimmedConformsToUrl = conformsToUrl.trim()
    if (
      conformsToField.some((v: any) =>
        typeof v === 'string'
          ? v.trim() === trimmedConformsToUrl
          : (v as any)['@id'] === trimmedConformsToUrl ||
            (v as any).id === trimmedConformsToUrl,
      )
    ) {
      return
    }

    conformsToField.push({ '@id': trimmedConformsToUrl })
    entity.conformsTo = conformsToField

    void this.handleSaveCrate(
      crate,
      nls.localize(
        'rockit/roCrateEditor/updateProfileAssociationHistory',
        'Update profile association',
      ),
    )
  }

  protected async removeSchemaMetadata(
    crate: Record<string, any>,
    entityId: string,
    layout: string | null,
    profile: Record<string, any> | undefined,
    profileUrl?: string,
    keepOrphans = false,
  ) {
    const entity = this.findEntity(crate, entityId)
    if (!entity || !entity['@type']) return

    const entityType = Array.isArray(entity['@type'])
      ? entity['@type'][0]
      : entity['@type']
    const inputNames: string[] = []

    if (profile && entityType && profile.classes && profile.classes[entityType]) {
      const classProfile = profile.classes[entityType]
      if (classProfile && Array.isArray(classProfile.inputs)) {
        for (const input of classProfile.inputs) {
          if (layout && input.group === layout && input?.name) {
            inputNames.push(input.name)
          }
        }
      }
    }

    if (inputNames.length === 0 && profileUrl) {
      const profileList = this.appStateService.profileList
      const trimmedProfileUrl = typeof profileUrl === 'string' ? profileUrl.trim() : ''

      let convertedContent: any | undefined =
        trimmedProfileUrl && profileList
          ? profileList.find((p: any) => (p?.id ?? '').trim() === trimmedProfileUrl)
              ?.content
          : undefined

      if (!convertedContent && trimmedProfileUrl && profileList) {
        const match = profileList.find((p: any) => {
          const value: any = p?.content as any
          const conformsTo = value?.conformsTo
          const auxRef = value?.aux?.reference
          return (
            (typeof conformsTo === 'string' && conformsTo.trim() === trimmedProfileUrl) ||
            (typeof auxRef === 'string' && auxRef.trim() === trimmedProfileUrl)
          )
        })
        convertedContent = match?.content as any
      }

      const schemaInputs =
        convertedContent?.classes?.[entityType]?.inputs ??
        convertedContent?.classes?.Dataset?.inputs ??
        convertedContent?.classes?.File?.inputs

      if (Array.isArray(schemaInputs)) {
        for (const input of schemaInputs) {
          if (input?.name) {
            inputNames.push(input.name)
          }
        }
      }
    }

    for (const inputName of inputNames) {
      const value = (entity as any)[inputName]
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item && typeof item === 'object' && item['@id']) {
            this.removeEntityFromGraph(crate, item['@id'], keepOrphans)
          }
        }
      } else if (value && typeof value === 'object' && value['@id']) {
        this.removeEntityFromGraph(crate, value['@id'], keepOrphans)
      }
      if (value !== undefined) {
        delete (entity as any)[inputName]
      }
    }
  }

  protected removeEntityFromGraph(
    crate: Record<string, any>,
    entityId: string,
    keepOrphans: boolean = false,
  ) {
    const entityToRemove = this.findEntity(crate, entityId)

    if (entityToRemove) {
      for (const key in entityToRemove) {
        if (entityToRemove[key]?.['@id']) {
          this.removeEntityFromGraph(crate, entityToRemove[key]['@id'], keepOrphans)
        }
      }

      const graph = crate['@graph'] as Record<string, any>[]

      if (!keepOrphans) {
        let referenceCount = 0

        for (const entity of graph) {
          for (const key in entity) {
            if (
              entity[key]?.['@id'] &&
              entity[key]['@id'] === entityId &&
              entity['@id'] !== entityId
            ) {
              referenceCount++
            }
          }
        }

        if (referenceCount <= 1) {
          const entityIndex = graph.indexOf(entityToRemove)
          if (entityIndex !== -1) {
            graph.splice(entityIndex, 1)
          }
        }
      }
    }
  }

  protected setDirtyState(dirty: boolean): void {
    if (this.dirtyState === dirty) {
      return
    }
    this.dirtyState = dirty
    setDirty(this, dirty)
    this.onDirtyChangedEmitter.fire()
  }

  protected unregisterFromAppState(): void {
    if (!this.id) {
      return
    }
    this.appStateService.unregisterEntityEditor(this.id)
  }

  getAssignedEntityId(): string | undefined {
    return this.assignedEntityId
  }

    scrollToValidationField(entityId: string, fieldName: string): void {
        if (!entityId || !fieldName) {
            return
        }
        this.validationFieldScrollRequest = {
            entityId,
            fieldName,
            nonce: ++this.validationFieldScrollNonce,
        }
        this.update()
    }

    protected async persistRoCrateToDisk(): Promise<void> {
        if (!this.appStateService.roCrate) {
            return
        }
        if (this.persistPromise) {
            return this.persistPromise
        }

    this.persistPromise = this.writeRoCrateFiles()
    try {
      await this.persistPromise
    } finally {
      this.persistPromise = undefined
    }
  }

  protected async writeRoCrateFiles(): Promise<void> {
    const crateData = this.appStateService.roCrate
    const roots = this.workspaceService.tryGetRoots()
    const rootUri = roots?.[0]?.resource
    if (!crateData || !rootUri) {
      return
    }

    try {
      await this.persistenceService.write(rootUri, crateData)
    } catch (error) {
      console.error('Failed to persist RO-Crate metadata:', error)
      this.messageService.error(nls.localize(
        'rockit/roCrateEditor/saveFailed',
        'Could not save the RO-Crate: {0}',
        error instanceof Error ? error.message : String(error),
      ))
      return
    }

    try {
      await this.writeRoCrateApprovalFile(
        this.appStateService.roCrateApproval as RoCrateApprovalFile | undefined,
      )
      this.appStateService.markRoCrateApprovalSaved(this.appStateService.roCrateApproval)
    } catch (error) {
      console.warn('Failed to persist RO-Crate approval sidecar:', error)
    }

    this.captureEntityBaseline(
      this.assignedEntityId ?? this.localSelectedEntityId ?? './',
      this.appStateService.roCrate,
    )
  }

  protected async writeRoCrateApprovalFile(
    approval: RoCrateApprovalFile | undefined,
  ): Promise<void> {
    const roots = this.workspaceService.tryGetRoots()
    const rootUri = roots?.[0]?.resource
    if (!rootUri) {
      return
    }

    const approvalUri = rootUri.resolve(RO_CRATE_APPROVAL_FILE)
    const approvalDirUri = approvalUri.parent
    if (!(await this.fileService.exists(approvalDirUri))) {
      await this.fileService.createFolder(approvalDirUri)
    }
    await writeUtf8TextFile(
      this.fileService,
      approvalUri,
      JSON.stringify(approval ?? [], null, 2),
    )
    const legacyApprovalUri = rootUri.resolve(RO_CRATE_APPROVAL_FILE_NAME)
    if (await this.fileService.exists(legacyApprovalUri)) {
      await this.fileService.delete(legacyApprovalUri)
    }
  }

  dispose(): void {
    this.unregisterFromAppState()
    this.crateSubscription?.dispose()
    this.dirtySubscription?.dispose()
    this.approvalSubscription?.dispose()
    this.structuralErrorsSubscription?.dispose()
    this.completeProfileSubscription?.dispose()
    this.profileListSubscription?.dispose()
    this.eirceiaSubscription?.dispose()
    this.schemasSubscription?.dispose()

    if (this.validationTimer) {
      clearTimeout(this.validationTimer)
      this.validationTimer = undefined
    }
    this.clearBackgroundValidationTimer()

    this.node.removeEventListener('focusin', this.handleFocusIn, true)
    this.onDirtyChangedEmitter.dispose()
    this.onContentChangedEmitter.dispose()
    super.dispose()
  }
}
