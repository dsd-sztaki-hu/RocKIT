// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import type {
    FrontendApplication,
    FrontendApplicationContribution,
} from '@theia/core/lib/browser'
import { OpenerService, open } from '@theia/core/lib/browser/opener-service'
import type { Disposable } from '@theia/core'
import { PreferenceScope } from '@theia/core'
import { findDuplicateRoCrateIds, type DuplicateEntityId } from '../../common/duplicate-ro-crate-ids'
import { RoCrateDuplicateIdsDialog } from './ro-crate-duplicate-ids-dialog'
import { CommandService, MessageService, PreferenceService } from '@theia/core/lib/common'
import { nls } from '@theia/core/lib/common/nls'
import { URI } from '@theia/core/lib/common/uri'
import { inject, injectable } from '@theia/core/shared/inversify'
import { FileService } from '@theia/filesystem/lib/browser/file-service'
import { WorkspaceCommands, WorkspaceService } from '@theia/workspace/lib/browser'
import {
    MetadataProfileManager,
    RoCrateHtmlGenerator,
    readUtf8TextFile,
    writeUtf8TextFile,
} from 'rockit-common/lib/browser'
import { LoadMaskService } from 'rockit-loadmask/lib/browser/loadmask-service'
import {
    findMissingRoCrateEntityNames,
    repairMissingRoCrateEntityNames,
} from 'rockit-common/lib/common/ro-crate-entity-name'
import {
    ROCKIT_IGNORE_DIR,
    ROCKIT_IGNORE_FILE,
    DEFAULT_IGNORED_ENTRIES,
    RO_CRATE_PREVIEW_FILE,
} from 'rockit-common/lib/common/ro-crate-technical-files'
import {
    AppStatePreferences,
    ROCrateExternalChangeAction,
    type ROCrateExternalChangeActionValue,
} from '../../common/app-state-preferences'
import { detectRoCrateStructuralErrors } from '../../common/ro-crate-structural-errors'
import type { RoCrateStructuralError } from '../../common/ro-crate-structural-errors'
import { planRoCrateStructuralRepair } from '../../common/ro-crate-repair-plan'
import { buildRoCrateRecoveryDialogModel } from '../../common/ro-crate-recovery-dialog-model'
import { applyRoCrateRepairPlan } from '../../common/apply-ro-crate-repair'
import {
    collectRoCrateChangedProperties,
    maintainRoCrateApprovalFile,
    parseRoCrateApprovalFile,
    removeRoCrateApprovalProperties,
    RO_CRATE_APPROVAL_FILE,
    RO_CRATE_APPROVAL_FILE_NAME,
    type RoCrateApprovalFile,
} from './ro-crate-approval'
import { AppStateService } from './app-state-service'
import { RoCrateHistoryService } from './ro-crate-history-service'
import { ROCrateDialog } from './ro-crate-dialog'
import { RoCrateIdConversionDialog } from './ro-crate-id-conversion-dialog'
import { RoCrateMissingNamesDialog } from './ro-crate-missing-names-dialog'
import { RoCrateStructuralRecoveryDialog } from './ro-crate-structural-recovery-dialog'

// import { loadInitialCrateAndProfile } from './initial-state-loader'

const REMOTE_RO_CRATE_CONVERSION_COMMAND_ID = 'RemoteRoCrateConversion.command'

class RoCrateOpeningCancelledError extends Error {
    constructor() {
        super('RO-Crate opening was cancelled')
        this.name = 'RoCrateOpeningCancelledError'
    }
}

class RoCrateOpeningDeferredError extends Error {
    constructor() {
        super('RO-Crate opening was deferred until frontend startup completes')
        this.name = 'RoCrateOpeningDeferredError'
    }
}

@injectable()
export class RoCrateLoaderContribution implements FrontendApplicationContribution {
    protected duplicateIdsDialog?: RoCrateDuplicateIdsDialog
    protected blockedMetadataUri?: URI
    protected blockedDuplicateIds: DuplicateEntityId[] = []
    @inject(AppStateService)
    protected readonly appStateService: AppStateService

    @inject(RoCrateHistoryService)
    protected readonly roCrateHistoryService: RoCrateHistoryService

    @inject(WorkspaceService)
    protected readonly workspaceService: WorkspaceService

    @inject(FileService)
    protected readonly fileService: FileService

    @inject(RoCrateHtmlGenerator)
    protected readonly roCrateHtmlGenerator: RoCrateHtmlGenerator

    @inject(MetadataProfileManager)
    protected readonly profileManagerService: MetadataProfileManager

    @inject(CommandService)
    protected readonly commandService: CommandService

    @inject(MessageService)
    protected readonly messageService: MessageService

    @inject(OpenerService)
    protected readonly openerService: OpenerService

    @inject(AppStatePreferences)
    protected readonly appStatePreferences: AppStatePreferences

    @inject(PreferenceService)
    protected readonly preferenceService: PreferenceService

    @inject(LoadMaskService)
    protected readonly loadMaskService: LoadMaskService

    protected initialProfileTemplate?: Record<string, any>
    protected metadataWatchDisposable?: Disposable
    protected metadataChangeDisposable?: Disposable
    protected metadataWatchRoot?: string
    protected metadataFileUri?: URI
    protected pendingExternalCheck?: ReturnType<typeof setTimeout>
    protected lastKnownMetadataJson?: string
    protected externalMetadataPromptInFlight?: string
    protected externalMetadataHandler?: (
        metadataUri: URI,
        externalCrate: Record<string, any>,
    ) => Promise<boolean>

    protected pendingAppStateProfileRefresh?: ReturnType<typeof setTimeout>
    protected pendingAppStateProfileRefreshCrate?: Record<string, any>
    protected lastObservedConformsToKey = ''
    protected invalidMetadataPromptInFlight = false
    protected schemasByConformsToCache?: Map<string, any>
    protected schemasByConformsToCachePromise?: Promise<Map<string, any>>
    protected readonly convertedProfileContentCache = new Map<string, any>()
    protected frontendStarted = false
    protected missingNamesPromptInFlight?: string
    protected lastStructuralNoticeKey?: string
    protected structuralRecoveryPromptInFlight?: string
    protected dismissedStructuralRecoveryKey?: string

    /**
     * Critical: lets us distinguish between:
     * - "startup: roots not ready yet" (do NOT wipe restored state)
     * - "workspace was open, then got closed" (OK to clear state)
     */
    protected hadWorkspaceRoots = false

    protected delay(ms: number): Promise<void> {
        return new Promise((resolve) => setTimeout(resolve, ms))
    }

    protected isTransientFilesystemError(error: unknown): boolean {
        const message = String((error as any)?.message ?? error ?? '')
        return /reconnecting channel|connection.*closed|connection.*disposed|channel.*closed|socket closed/i.test(
            message,
        )
    }

    protected async metadataFileExistsWithRetry(
        metadataUri: URI,
        attempts = 3,
        delayMs = 400,
    ): Promise<boolean | undefined> {
        for (let attempt = 0; attempt < attempts; attempt += 1) {
            if (attempt > 0) {
                await this.delay(delayMs)
            }
            try {
                if (await this.fileService.exists(metadataUri)) {
                    return true
                }
            } catch (error) {
                if (this.isTransientFilesystemError(error)) {
                    console.warn('Metadata file check hit transient filesystem error:', error)
                    return undefined
                }
                throw error
            }
        }
        return false
    }

    async onStart(app: FrontendApplication): Promise<void> {
        await this.appStateService.ready

        try {
            const locale = String(
                nls.localization?.languageId ?? nls.locale ?? nls.defaultLocale ?? 'en',
            ).toLowerCase()
            const profileModule = locale.split(/[-_]/, 1)[0] === 'hu'
                ? await import('../../../data/init_profile.hu.json')
                : await import('../../../data/init_profile.json')
            this.initialProfileTemplate = profileModule.default
            this.appStateService.setInitialProfileTemplate(profileModule.default)
            this.appStateService.profile = profileModule.default
        } catch (error) {
            console.error('Failed to load initial profile data:', error)
            this.initialProfileTemplate = undefined
            this.appStateService.setInitialProfileTemplate(undefined)
            this.appStateService.profile = undefined
        }

        await this.syncRoCrateFromWorkspace()

        // If roots were not ready yet, sync exited early and preserved restored state,
        // so we refresh profiles here. If roots were available, sync already did it.
        if (!this.hadWorkspaceRoots) {
            await this.refreshProfileList(this.appStateService.roCrate)
            await this.refreshCompleteProfile(this.appStateService.roCrate)
        }

        this.watchSchemaChanges()
        this.watchAppStateCrateChanges()

        this.workspaceService.onWorkspaceChanged(() => {
            void this.syncRoCrateFromWorkspace()
        })
        this.workspaceService.onWorkspaceLocationChanged(() => {
            void this.syncRoCrateFromWorkspace()
        })
        // Filesystem watchers can miss events while a streamed Drive mount is
        // disconnected or the app is suspended. Re-read on resume and periodically.
        const reconcileLocalMetadata = () => {
            const root = this.workspaceService.tryGetRoots()?.[0]?.resource
            if (root?.scheme === 'file') {
                this.scheduleExternalMetadataCheck()
            }
        }
        window.addEventListener('focus', reconcileLocalMetadata)
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) {
                reconcileLocalMetadata()
            }
        })
        window.setInterval(() => {
            if (!document.hidden) {
                reconcileLocalMetadata()
            }
        }, 60_000)
        this.frontendStarted = true
    }

    public async refresh(): Promise<void> {
        await this.syncRoCrateFromWorkspace()
    }

    /** A platform integration may take ownership of changes in a local workspace. */
    public registerExternalMetadataHandler(
        handler: (metadataUri: URI, externalCrate: Record<string, any>) => Promise<boolean>,
    ): Disposable {
        this.externalMetadataHandler = handler
        return { dispose: () => {
            if (this.externalMetadataHandler === handler) this.externalMetadataHandler = undefined
        } }
    }

    /** Show a three-way merge without changing the saved snapshot or provider. */
    public async previewMergedRoCrate(
        workspaceUri: string,
        metadataJson: string,
        expectedCrate: Record<string, any>,
    ): Promise<boolean> {
        const merged = JSON.parse(metadataJson) as Record<string, any>
        if (!merged || typeof merged !== 'object' || !Array.isArray(merged['@graph'])) {
            throw new Error('The merged RO-Crate metadata is invalid.')
        }
        const root = this.workspaceService.tryGetRoots()?.[0]?.resource
        if (root?.toString() !== workspaceUri || this.appStateService.roCrate !== expectedCrate) {
            return false
        }
        this.lastObservedConformsToKey = this.buildConformsToKey(merged)
        this.roCrateHistoryService.applyRoCrateChange(merged, {
            label: nls.localize(
                'rockit/appState/externalChanges/mergePreviewHistory',
                'Preview remote-storage merge',
            ),
            trackHistory: true,
        })
        this.appStateService.dirty = this.appStateService.isRoCrateDirty(merged)
        await this.refreshProfileList(merged)
        await this.refreshCompleteProfile(merged)
        return true
    }

    public async revertToSavedRoCrate(
        metadataJson?: string,
        onlyIfClean = false,
    ): Promise<boolean> {
        const roots = this.workspaceService.tryGetRoots()
        const rootUri = roots?.[0]?.resource
        if (!rootUri) {
            return false
        }
        const initialCrate = this.appStateService.roCrate
        const canApply = () => {
            const currentRoot = this.workspaceService.tryGetRoots()?.[0]?.resource
            const currentCrate = this.appStateService.roCrate
            return currentRoot?.toString() === rootUri.toString() && (
                !onlyIfClean || (
                    currentCrate === initialCrate &&
                    !this.appStateService.isRoCrateDirty(currentCrate)
                )
            )
        }
        if (!canApply()) {
            return false
        }

        this.ensureMetadataWatch(rootUri)

        const roCrateUri = rootUri.resolve('ro-crate-metadata.json')
        const exists = await this.fileService.exists(roCrateUri)
        if (!canApply()) {
            return false
        }
        if (!exists) {
            await this.deleteRoCrateApprovalFiles(roCrateUri)
            this.updateState(undefined, false)
            await this.refreshProfileList(undefined)
            await this.refreshCompleteProfile(undefined)
            void this.promptForCrateRecovery(rootUri, false)
            return false
        }

        try {
            const crate = metadataJson === undefined
                ? await this.loadRoCrateWithNormalization(roCrateUri)
                : await this.normalizeLoadedRoCrate(
                    roCrateUri,
                    JSON.parse(metadataJson) as Record<string, any>,
                )
            const approval = await this.loadRoCrateApprovalForMetadata(roCrateUri)
            if (!canApply()) {
                return false
            }
            const changed = this.applyRevertedState(crate, approval, roCrateUri)
            if (this.appStateService.isROCrateInvalid) {
                await this.refreshProfileList(undefined)
                await this.refreshCompleteProfile(undefined)
                void this.promptForStructuralRecovery(roCrateUri)
                return changed
            }
            await this.refreshProfileList(crate)
            await this.refreshCompleteProfile(crate)
            return true
        } catch (parseError) {
            if (!canApply()) {
                return false
            }
            if (
                parseError instanceof RoCrateOpeningCancelledError ||
                parseError instanceof RoCrateOpeningDeferredError
            ) {
                return false
            }
            console.error('Parsing error: ', parseError)
            this.updateState(undefined, true)
            await this.refreshProfileList(undefined)
            await this.refreshCompleteProfile(undefined)
            void this.promptForCrateRecovery(rootUri, true)
            return false
        }
    }

    protected async syncRoCrateFromWorkspace(): Promise<void> {
        const roots = this.workspaceService.tryGetRoots()

        if (!roots || roots.length === 0) {
            this.disposeMetadataWatch()
            if (this.hadWorkspaceRoots) {
                this.updateState(undefined, false)
                this.appStateService.ignoreList = undefined
                this.appStateService.setIgnoreListSnapshot(undefined)
                await this.refreshProfileList(undefined)
                await this.refreshCompleteProfile(undefined)
            }
            return
        }

        const rootUri = roots[0].resource

        // Remote workspaces publish a provisional root before their hosted file-system
        // provider has activated.  It is useful to the plugin host and layout, but it
        // must not be interpreted as a mounted folder with missing metadata.
        if (rootUri.scheme !== 'file' && !this.workspaceService.workspace) {
            return
        }

        const loadMask = rootUri.scheme === 'file'
            ? undefined
            : this.loadMaskService.show({
                message: nls.localize(
                    'rockit/appState/loadingRemoteWorkspace',
                    'Loading RO-Crate metadata from remote storage…',
                ),
                delay: 0,
            })
        try {
            await this.syncRoCrateFromMountedWorkspace(rootUri)
        } finally {
            loadMask?.dispose()
        }
    }

    protected async syncRoCrateFromMountedWorkspace(rootUri: URI): Promise<void> {
        this.hadWorkspaceRoots = true
        if (rootUri.scheme === 'file') {
            try {
                const root = await this.fileService.resolve(rootUri)
                if (!root.isDirectory) {
                    return
                }
            } catch {
                // A missing Drive mount must not be interpreted as a deleted
                // metadata file or offered to the RO-Crate creation dialog.
                return
            }
        }
        this.ensureMetadataWatch(rootUri)
        await this.syncIgnoredEntriesFromWorkspace(rootUri)

        try {
            const roCrateUri = rootUri.resolve('ro-crate-metadata.json')
            const exists = await this.metadataFileExistsWithRetry(roCrateUri)
            if (exists === undefined) {
                return
            }

                if (exists) {
                    try {
                        const crate = await this.loadRoCrateWithNormalization(roCrateUri)
                        const approval = await this.loadRoCrateApprovalForMetadata(roCrateUri)
                        this.updateState(crate, false, approval, roCrateUri)
                        if (this.appStateService.isROCrateInvalid) {
                            await this.refreshProfileList(undefined)
                            await this.refreshCompleteProfile(undefined)
                            void this.promptForStructuralRecovery(roCrateUri)
                            return
                        }
                        await this.refreshProfileList(crate)
                        await this.refreshCompleteProfile(crate)
                    } catch (parseError) {
                        if (
                            parseError instanceof RoCrateOpeningCancelledError ||
                            parseError instanceof RoCrateOpeningDeferredError
                        ) {
                            return
                        }
                        if (rootUri.scheme === 'file' && !(parseError instanceof SyntaxError)) {
                            // Streamed files may be listed before Drive finishes
                            // downloading their contents. Keep the last good crate.
                            console.warn('RO-Crate metadata could not be read yet:', parseError)
                            this.scheduleExternalMetadataCheck(5000)
                            return
                        }
                        console.error('Parsing error: ', parseError)
                        this.updateState(undefined, true)
                        await this.refreshProfileList(undefined)
                        await this.refreshCompleteProfile(undefined)
                        void this.promptForCrateRecovery(rootUri, true)
                    }
                    return
                }

            await this.deleteRoCrateApprovalFiles(roCrateUri)
            this.updateState(undefined, false)
            await this.refreshProfileList(undefined)
            await this.refreshCompleteProfile(undefined)
            void this.promptForCrateRecovery(rootUri, false)
        } catch (error) {
            if (this.isTransientFilesystemError(error)) {
                console.warn('Skipping RO-Crate workspace sync during transient filesystem error:', error)
                return
            }
            this.updateState(undefined, true)
            await this.refreshProfileList(undefined)
            await this.refreshCompleteProfile(undefined)
        }
    }

    protected async promptForCrateRecovery(
        rootUri: URI,
        jsonExists: boolean,
    ): Promise<void> {
        const dialog = new ROCrateDialog(
            this.workspaceService,
            this.fileService,
            this.roCrateHtmlGenerator,
            this.commandService,
            this.messageService,
            jsonExists,
        )
        await dialog.open()

        const roots = this.workspaceService.tryGetRoots()
        if (!roots || roots.length === 0) {
            return
        }

        const currentRoot = roots[0].resource
        if (currentRoot.toString() !== rootUri.toString()) {
            return
        }

        const roCrateUri = currentRoot.resolve('ro-crate-metadata.json')
        const exists = await this.fileService.exists(roCrateUri)
        if (!exists) {
            return
        }

        try {
            const crate = await this.loadRoCrateWithNormalization(roCrateUri)
            const approval = await this.loadRoCrateApprovalForMetadata(roCrateUri)
            this.updateState(crate, false, approval, roCrateUri)
            await this.refreshProfileList(crate)
            await this.refreshCompleteProfile(crate)
        } catch (error) {
            if (
                error instanceof RoCrateOpeningCancelledError ||
                error instanceof RoCrateOpeningDeferredError
            ) {
                return
            }
            this.updateState(undefined, true)
            await this.refreshProfileList(undefined)
            await this.refreshCompleteProfile(undefined)
        }
    }

    private async loadRoCrateWithNormalization(
        metadataUri: URI,
    ): Promise<Record<string, any>> {
        const crate = await this.readRoCrateJson(metadataUri)
        return this.normalizeLoadedRoCrate(metadataUri, crate)
    }

    private async normalizeLoadedRoCrate(
        metadataUri: URI,
        crate: Record<string, any>,
    ): Promise<Record<string, any>> {
        if (detectRoCrateStructuralErrors(crate).length > 0) {
            return crate
        }
        await this.ensureUniqueEntityIds(metadataUri, crate)
        const crateWithNormalizedIds = await this.ensureRelativeIdsIfNeeded(metadataUri, crate)
        return this.ensureEntityNames(metadataUri, crateWithNormalizedIds)
    }

    private async readRoCrateJson(metadataUri: URI): Promise<Record<string, any>> {
        return JSON.parse(await readUtf8TextFile(this.fileService, metadataUri))
    }

    private structuralPromptKey(metadataUri: URI, text: string): string {
        let hash = 2166136261
        for (let index = 0; index < text.length; index += 1) {
            hash = Math.imul(hash ^ text.charCodeAt(index), 16777619)
        }
        return `${metadataUri.toString()}:${text.length}:${hash >>> 0}`
    }

    private async promptForStructuralRecovery(metadataUri: URI): Promise<void> {
        const uriKey = metadataUri.toString()
        if (this.structuralRecoveryPromptInFlight === uriKey) return
        this.structuralRecoveryPromptInFlight = uriKey
        try {
            const originalText = await readUtf8TextFile(this.fileService, metadataUri)
            const key = this.structuralPromptKey(metadataUri, originalText)
            if (this.dismissedStructuralRecoveryKey === key) return
            const original = JSON.parse(originalText) as Record<string, unknown>
            const plans = planRoCrateStructuralRepair(original)
            if (plans.length === 0) return

            const choice = await new RoCrateStructuralRecoveryDialog(plans).open()
            this.dismissedStructuralRecoveryKey = key
            const currentRoot = this.workspaceService.tryGetRoots()?.[0]?.resource
            if (!currentRoot || currentRoot.resolve('ro-crate-metadata.json').toString() !== uriKey) return

            if (choice === 'open-json') {
                await open(this.openerService, metadataUri)
            } else if (choice === 'apply-repair') {
                if (!buildRoCrateRecoveryDialogModel(plans).canApply) return
                await this.applyStructuralRepair(metadataUri, originalText, original, plans)
            } else if (choice === 'regenerate') {
                const regeneration = new ROCrateDialog(
                    this.workspaceService,
                    this.fileService,
                    this.roCrateHtmlGenerator,
                    this.commandService,
                    this.messageService,
                    true,
                    {
                        structuralError: true,
                        beforeGenerate: async () => {
                            if (this.workspaceService.tryGetRoots()?.[0]?.resource.toString() !== currentRoot.toString()) {
                                throw new Error('The workspace changed after the recovery preview.')
                            }
                            await this.assertMetadataUnchanged(metadataUri, originalText)
                            await this.backUpMetadata(metadataUri)
                            await this.assertMetadataUnchanged(metadataUri, originalText)
                        },
                        beforeWrite: async () => {
                            if (this.workspaceService.tryGetRoots()?.[0]?.resource.toString() !== currentRoot.toString()) {
                                throw new Error('The workspace changed during RO-Crate regeneration.')
                            }
                            await this.assertMetadataUnchanged(metadataUri, originalText)
                        },
                    },
                )
                await regeneration.open()
                if (this.workspaceService.tryGetRoots()?.[0]?.resource.toString() === currentRoot.toString()) {
                    await this.syncRoCrateFromWorkspace()
                }
            }
        } catch (error) {
            console.error('RO-Crate structural recovery failed:', error)
            this.messageService.error(nls.localize(
                'rockit/appState/structuralRecovery/failed',
                'Could not complete RO-Crate recovery. Check the metadata file and its backup before trying again.',
            ))
        } finally {
            if (this.structuralRecoveryPromptInFlight === uriKey) {
                this.structuralRecoveryPromptInFlight = undefined
            }
        }
    }

    private async assertMetadataUnchanged(metadataUri: URI, originalText: string): Promise<void> {
        if (await readUtf8TextFile(this.fileService, metadataUri) !== originalText) {
            throw new Error('ro-crate-metadata.json changed after the recovery preview; reload it before repairing.')
        }
    }

    private async backUpMetadata(metadataUri: URI): Promise<URI> {
        const backupDirectory = metadataUri.parent.resolve('.rockit/backups')
        await this.fileService.createFolder(backupDirectory)
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
        for (let suffix = 0; suffix < 100; suffix += 1) {
            const name = `ro-crate-metadata-${timestamp}${suffix ? `-${suffix}` : ''}.json`
            const backupUri = backupDirectory.resolve(name)
            if (await this.fileService.exists(backupUri)) continue
            await this.fileService.copy(metadataUri, backupUri, { overwrite: false })
            return backupUri
        }
        throw new Error('Could not reserve a unique RO-Crate metadata backup name.')
    }

    private async applyStructuralRepair(
        metadataUri: URI,
        originalText: string,
        original: Record<string, unknown>,
        plans: ReturnType<typeof planRoCrateStructuralRepair>,
    ): Promise<void> {
        const repaired = applyRoCrateRepairPlan(original, plans)
        await this.assertMetadataUnchanged(metadataUri, originalText)
        const backupUri = await this.backUpMetadata(metadataUri)
        await this.assertMetadataUnchanged(metadataUri, originalText)

        this.appStateService.beginRoCrateSave()
        try {
            await writeUtf8TextFile(this.fileService, metadataUri, JSON.stringify(repaired, null, 2))
            try {
                const html = this.roCrateHtmlGenerator.generate(repaired)
                await writeUtf8TextFile(this.fileService, metadataUri.parent.resolve(RO_CRATE_PREVIEW_FILE), html)
            } catch (error) {
                console.warn('Failed to update RO-Crate preview after structural repair:', error)
            }
        } finally {
            this.appStateService.endRoCrateSave()
        }
        this.messageService.info(nls.localize(
            'rockit/appState/structuralRecovery/backupCreated',
            'Original RO-Crate metadata saved to {0}.',
            backupUri.path.toString(),
        ))
        await this.syncRoCrateFromWorkspace()
    }

    protected async ensureUniqueEntityIds(metadataUri: URI, crate: Record<string, any>): Promise<void> {
        const duplicates = findDuplicateRoCrateIds(crate)
        if (!duplicates.length) {
            this.clearDuplicateIdsPause()
            return
        }
        await this.pauseForDuplicateIds(metadataUri, duplicates)
        throw new RoCrateOpeningDeferredError()
    }

    protected async pauseForDuplicateIds(metadataUri: URI, duplicates: DuplicateEntityId[], showDialog = false): Promise<void> {
        const firstDetection = !this.blockedMetadataUri
        this.blockedMetadataUri = metadataUri
        this.blockedDuplicateIds = duplicates
        this.updateState(undefined, false)
        this.appStateService.profileList = undefined
        this.appStateService.completeProfile = undefined
        this.duplicateIdsDialog?.setDuplicates(duplicates)
        if ((firstDetection || showDialog) && !this.duplicateIdsDialog) {
            // Let startup and the original key event finish before opening a modal.
            setTimeout(() => { void this.showDuplicateIdsDialog().catch(error => {
                console.error('Failed to show duplicate entity IDs:', error)
            }) }, 0)
        }
    }

    protected clearDuplicateIdsPause(): void {
        this.blockedMetadataUri = undefined
        this.blockedDuplicateIds = []
        this.duplicateIdsDialog?.close()
        this.duplicateIdsDialog?.dispose()
        this.duplicateIdsDialog = undefined
    }

    protected async showDuplicateIdsDialog(): Promise<void> {
        const metadataUri = this.blockedMetadataUri
        if (!metadataUri || this.duplicateIdsDialog) return
        const dialog = new RoCrateDuplicateIdsDialog(this.blockedDuplicateIds, () => this.recheckDuplicateIds())
        this.duplicateIdsDialog = dialog
        try {
            await dialog.open()
            if (this.blockedMetadataUri?.toString() !== metadataUri.toString()) return
            await this.commandService.executeCommand(WorkspaceCommands.CLOSE.id)
        } finally {
            if (this.duplicateIdsDialog === dialog) this.duplicateIdsDialog = undefined
        }
    }

    protected async recheckDuplicateIds(): Promise<void> {
        const metadataUri = this.blockedMetadataUri
        if (!metadataUri) return
        let crate: Record<string, any>
        try {
            crate = await this.readRoCrateJson(metadataUri)
        } catch {
            const message = nls.localize('rockit/appState/duplicateIds/parseError', 'The metadata JSON could not be read or parsed. Correct the file and save it before checking again.')
            this.duplicateIdsDialog?.showReadError(message)
            this.messageService.error(message)
            return
        }
        if (this.blockedMetadataUri?.toString() !== metadataUri.toString()) return
        const duplicates = findDuplicateRoCrateIds(crate)
        if (duplicates.length) {
            await this.pauseForDuplicateIds(metadataUri, duplicates, true)
        } else {
            await this.refresh()
        }
    }

    private async ensureEntityNames(
        metadataUri: URI,
        crate: Record<string, any>,
    ): Promise<Record<string, any>> {
        const missingNames = findMissingRoCrateEntityNames(crate)
        if (missingNames.length === 0) {
            return crate
        }

        if (!this.frontendStarted) {
            this.deferMissingNamesPrompt(metadataUri, crate)
            throw new RoCrateOpeningDeferredError()
        }

        return this.promptToGenerateMissingNames(metadataUri, crate)
    }

    private deferMissingNamesPrompt(
        metadataUri: URI,
        crate: Record<string, any>,
    ): void {
        const promptKey = metadataUri.toString()
        if (this.missingNamesPromptInFlight === promptKey) {
            return
        }

        this.missingNamesPromptInFlight = promptKey
        this.updateState(undefined, false)
        this.appStateService.profileList = undefined
        this.appStateService.completeProfile = undefined

        setTimeout(() => {
            void (async () => {
                try {
                    const currentRoot = this.workspaceService.tryGetRoots()?.[0]?.resource
                    if (
                        !currentRoot ||
                        currentRoot.resolve('ro-crate-metadata.json').toString() !== promptKey
                    ) {
                        return
                    }
                    await this.promptToGenerateMissingNames(metadataUri, crate)
                    await this.syncRoCrateFromWorkspace()
                } catch (error) {
                    if (!(error instanceof RoCrateOpeningCancelledError)) {
                        console.error('Failed to resolve missing RO-Crate entity names:', error)
                        this.messageService.error(
                            nls.localize(
                                'rockit/appState/missingNames/failed',
                                'Failed to generate missing RO-Crate entity names.',
                            ),
                        )
                    }
                } finally {
                    if (this.missingNamesPromptInFlight === promptKey) {
                        this.missingNamesPromptInFlight = undefined
                    }
                }
            })()
        }, 0)
    }

    private async promptToGenerateMissingNames(
        metadataUri: URI,
        crate: Record<string, any>,
    ): Promise<Record<string, any>> {
        const missingNames = findMissingRoCrateEntityNames(crate)
        if (missingNames.length === 0) {
            return crate
        }

        const dialog = new RoCrateMissingNamesDialog(missingNames)
        const shouldGenerate = await dialog.open()
        if (shouldGenerate !== true) {
            await this.commandService.executeCommand(WorkspaceCommands.CLOSE.id)
            throw new RoCrateOpeningCancelledError()
        }

        const repairedCrate = repairMissingRoCrateEntityNames(crate, missingNames)
        this.appStateService.beginRoCrateSave()
        try {
            await writeUtf8TextFile(
                this.fileService,
                metadataUri,
                JSON.stringify(repairedCrate, null, 2),
            )

            const existingApproval = await this.loadRoCrateApprovalForMetadata(metadataUri)
            const repairedApproval = removeRoCrateApprovalProperties(
                existingApproval,
                missingNames
                    .filter((issue): issue is typeof issue & { entityId: string } =>
                        typeof issue.entityId === 'string',
                    )
                    .map((issue) => ({
                        entityId: issue.entityId,
                        propertyName: 'name',
                    })),
            )
            if (existingApproval !== undefined) {
                await this.writeRoCrateApprovalFile(metadataUri, repairedApproval)
            }

            try {
                const previewUri = metadataUri.parent.resolve(RO_CRATE_PREVIEW_FILE)
                const htmlContent = this.roCrateHtmlGenerator.generate(repairedCrate)
                await writeUtf8TextFile(this.fileService, previewUri, htmlContent)
            } catch (error) {
                console.warn('Failed to update RO-Crate preview after generating names:', error)
            }
        } finally {
            this.appStateService.endRoCrateSave()
        }

        this.messageService.info(
            nls.localize(
                'rockit/appState/missingNames/generated',
                'Generated {0} missing entity names.',
                missingNames.length,
            ),
        )
        return repairedCrate
    }

    private async ensureRelativeIdsIfNeeded(
        metadataUri: URI,
        crate: Record<string, any>,
    ): Promise<Record<string, any>> {
        if (!this.needsIdConversion(crate)) {
            return crate
        }

        const dialog = new RoCrateIdConversionDialog()
        const isCurrentMetadata = () =>
            this.workspaceService.tryGetRoots()?.[0]?.resource
                .resolve('ro-crate-metadata.json').toString() === metadataUri.toString()

        void dialog.open().then(async (shouldConvert) => {
            if (!shouldConvert || !isCurrentMetadata()) {
                return
            }

            const converted = await this.commandService.executeCommand<boolean>(
                REMOTE_RO_CRATE_CONVERSION_COMMAND_ID,
            )
            if (!converted || !isCurrentMetadata()) {
                return
            }

            const currentCrate = this.appStateService.roCrate
            try {
                await this.refreshProfileList(currentCrate)
                await this.refreshCompleteProfile(currentCrate)
            } catch (error) {
                console.error('Error refreshing complete profile after conversion:', error)
            }
        }).catch((error) => {
            console.error('RO-Crate conversion failed:', error)
            void this.messageService.error(
                nls.localize(
                    'rockit/appState/idConversion/failed',
                    'Failed to update RO-Crate metadata to workspace-relative IDs.',
                ),
            )
        })

        return crate
    }

    private needsIdConversion(crate: Record<string, any>): boolean {
        const arpPid = this.getRootArpPid(crate)
        if (!arpPid) {
            return false
        }

        const graph = Array.isArray(crate?.['@graph']) ? crate['@graph'] : []
        for (const entry of graph) {
            if (!entry || typeof entry !== 'object') continue

            const rawType = (entry as any)['@type']
            const types: string[] = Array.isArray(rawType)
                ? rawType.filter((t): t is string => typeof t === 'string')
                : typeof rawType === 'string'
                    ? [rawType]
                    : []

            const relevant = types.some((t) => t === 'File' || t === 'Dataset')
            if (!relevant) continue

            const id =
                typeof (entry as any)['@id'] === 'string' ? (entry as any)['@id'].trim() : ''
            if (!id) {
                continue
            }

            if (types.includes('Dataset') && (id === './' || id === '.')) {
                continue
            }

            if (this.isArpLocalEntityId(id, arpPid)) {
                return true
            }
        }
        return false
    }

    private getRootArpPid(crate: Record<string, any>): string | undefined {
        const rootDataset = this.getRootDataset(crate)
        const arpPid =
            rootDataset && typeof rootDataset['@arpPid'] === 'string'
                ? rootDataset['@arpPid'].trim()
                : ''
        return arpPid || undefined
    }

    private isArpLocalEntityId(id: string, arpPid: string): boolean {
        const trimmedId = id.trim()
        if (!trimmedId || !arpPid) {
            return false
        }

        const prefixes = [
            `https://w3id.org/arp/ro-id/${arpPid}/file/`,
            `https://w3id.org/arp/dev/ro-id/${arpPid}/file/`,
        ]
        return prefixes.some((prefix) => trimmedId.startsWith(prefix) && trimmedId.length > prefix.length)
    }

    private getRootDataset(crate: Record<string, any>): Record<string, any> | undefined {
        const graph = Array.isArray(crate?.['@graph']) ? crate['@graph'] : []
        return graph.find((entry) => {
            if (!entry || typeof entry !== 'object') {
                return false
            }

            const id = typeof (entry as any)['@id'] === 'string' ? (entry as any)['@id'].trim() : ''
            const rawType = (entry as any)['@type']
            const types: string[] = Array.isArray(rawType)
                ? rawType.filter((t): t is string => typeof t === 'string')
                : typeof rawType === 'string'
                    ? [rawType]
                    : []

            return (id === './' || id === '.') && types.includes('Dataset')
        }) as Record<string, any> | undefined
    }

    private updateState(
        content: Record<string, any> | undefined,
        isInvalid: boolean,
        roCrateApproval?: RoCrateApprovalFile,
        metadataUri?: URI,
    ): void {
        this.roCrateHistoryService.clear()
        this.lastObservedConformsToKey = this.buildConformsToKey(content)
        this.appStateService.roCrateMetadataUri = metadataUri?.toString()
        this.appStateService.roCrate = content
        this.appStateService.roCrateApproval = content ? roCrateApproval : undefined
        const structuralErrors = content ? detectRoCrateStructuralErrors(content) : []
        if (structuralErrors.length === 0) this.dismissedStructuralRecoveryKey = undefined
        this.appStateService.resetValidationForLoadedCrate(structuralErrors)
        this.appStateService.isROCrateInvalid = isInvalid || structuralErrors.length > 0
        this.notifyStructuralErrors(structuralErrors)
        this.appStateService.setRoCrateSnapshot(content)
        this.appStateService.setRoCrateApprovalSnapshot(content ? roCrateApproval : undefined)
        this.appStateService.dirty = false
        this.lastKnownMetadataJson = this.normalizeCrate(content)
    }

    private applyRevertedState(
        content: Record<string, any>,
        roCrateApproval: RoCrateApprovalFile | undefined,
        metadataUri: URI,
    ): boolean {
        this.lastObservedConformsToKey = this.buildConformsToKey(content)
        this.appStateService.roCrateMetadataUri = metadataUri.toString()
        const changed = this.roCrateHistoryService.applyRoCrateChange(content, {
            label: nls.localize(
                'rockit/appState/externalChanges/revertHistory',
                'Revert to saved RO-Crate',
            ),
            trackHistory: true,
            mergeWithNext: true,
        })
        this.roCrateHistoryService.applyRoCrateApprovalChange(roCrateApproval, {
            label: nls.localize(
                'rockit/appState/externalChanges/revertHistory',
                'Revert to saved RO-Crate',
            ),
            trackHistory: true,
            mergeWithPrevious: true,
        })
        const structuralErrors = detectRoCrateStructuralErrors(content)
        this.appStateService.resetValidationForLoadedCrate(structuralErrors)
        this.appStateService.isROCrateInvalid = structuralErrors.length > 0
        this.notifyStructuralErrors(structuralErrors)
        this.appStateService.setRoCrateSnapshot(content)
        this.appStateService.setRoCrateApprovalSnapshot(roCrateApproval)
        this.appStateService.dirty = false
        this.lastKnownMetadataJson = this.normalizeCrate(content)
        return changed
    }

    private notifyStructuralErrors(errors: RoCrateStructuralError[]): void {
        if (errors.length === 0) {
            this.lastStructuralNoticeKey = undefined
            return
        }
        const root = this.workspaceService.tryGetRoots()?.[0]?.resource.toString() ?? ''
        const key = `${root}:${errors.map((error) => error.code).join(',')}`
        if (key === this.lastStructuralNoticeKey) {
            return
        }
        this.lastStructuralNoticeKey = key
        void this.messageService.error(
            nls.localize(
                'rockit/appState/structuralErrors/notice',
                'RO-Crate metadata has structural errors. Review Validation Errors and repair ro-crate-metadata.json before editing.',
            ),
        )
    }

    protected ensureMetadataWatch(rootUri: URI): void {
        const rootKey = rootUri.toString()
        if (this.metadataWatchRoot === rootKey) {
            return
        }
        this.disposeMetadataWatch()
        this.metadataWatchRoot = rootKey
        this.metadataFileUri = rootUri.resolve('ro-crate-metadata.json')
        this.metadataWatchDisposable = this.fileService.watch(rootUri)
        this.metadataChangeDisposable = this.fileService.onDidFilesChange((event) => {
            const metadataUri = this.metadataFileUri
            if (!metadataUri) {
                return
            }
            if (!event.contains(metadataUri)) {
                return
            }
            this.scheduleExternalMetadataCheck()
        })
    }

    protected disposeMetadataWatch(): void {
        this.clearDuplicateIdsPause()
        this.metadataWatchDisposable?.dispose()
        this.metadataChangeDisposable?.dispose()
        this.metadataWatchDisposable = undefined
        this.metadataChangeDisposable = undefined
        this.metadataWatchRoot = undefined
        this.metadataFileUri = undefined
    }

    protected scheduleExternalMetadataCheck(delayMs = 300): void {
        if (this.pendingExternalCheck) {
            clearTimeout(this.pendingExternalCheck)
        }
        this.pendingExternalCheck = setTimeout(() => {
            void this.handleExternalMetadataChange()
        }, delayMs)
    }

    protected async handleExternalMetadataChange(): Promise<void> {
        this.pendingExternalCheck = undefined
        // External repairs are checked explicitly by the duplicate-ID dialog.
        if (this.blockedMetadataUri) return
        if (this.appStateService.wasRoCrateSavedRecently()) {
            // A real external edit can arrive during the own-write guard. The
            // normalized content comparison below will discard our own save.
            this.pendingExternalCheck = setTimeout(() => {
                void this.handleExternalMetadataChange()
            }, 3200)
            return
        }
        const root = this.workspaceService.tryGetRoots()?.[0]?.resource
        if (!root) {
            return
        }
        const metadataUri = root.resolve('ro-crate-metadata.json')
        if (metadataUri.scheme !== 'file') {
            // Remote-storage providers report metadata revisions through the
            // structured review flow. Do not race that flow with the generic
            // local-filesystem external-change prompt.
            return
        }
        try {
            const stat = await this.fileService.resolve(root)
            if (!stat.isDirectory) {
                return
            }
        } catch {
            // Preserve the in-memory crate while Drive for desktop is offline.
            return
        }
        const exists = await this.metadataFileExistsWithRetry(metadataUri)
        if (exists === undefined) {
            this.scheduleExternalMetadataCheck()
            return
        }
        if (!exists) {
            const shouldWarn = Boolean(
                this.appStateService.roCrate || this.lastKnownMetadataJson,
            )
            await this.deleteRoCrateApprovalFiles(metadataUri)
            this.updateState(undefined, false)
            await this.refreshProfileList(undefined)
            await this.refreshCompleteProfile(undefined)
            if (shouldWarn) {
                this.messageService.warn(
                    nls.localize(
                        'rockit/appState/externalChanges/missing',
                        'ro-crate-metadata.json was removed or is missing on disk.',
                    ),
                )
                void this.promptForCrateRecovery(root, false)
            }
            return
        }

        let parsed: Record<string, any>
        try {
            parsed = await this.readRoCrateJson(metadataUri)
        } catch (error) {
            if (error instanceof SyntaxError) {
                await this.promptToRestoreInvalidMetadata(metadataUri)
            } else {
                console.warn('RO-Crate metadata could not be read yet:', error)
                this.pendingExternalCheck = setTimeout(() => {
                    void this.handleExternalMetadataChange()
                }, 5000)
            }
            return
        }

        const duplicates = findDuplicateRoCrateIds(parsed)
        if (duplicates.length) {
            await this.pauseForDuplicateIds(metadataUri, duplicates)
            return
        }
        const normalized = this.normalizeCrate(parsed)
        if (!normalized) {
            return
        }
        const action =
            this.appStatePreferences[ROCrateExternalChangeAction] ??
            ('prompt' as ROCrateExternalChangeActionValue)
        if (normalized === this.lastKnownMetadataJson) {
            return
        }
        if (this.externalMetadataHandler) {
            try {
                if (await this.externalMetadataHandler(metadataUri, parsed)) {
                    this.lastKnownMetadataJson = normalized
                    return
                }
            } catch (error) {
                this.messageService.error(nls.localize(
                    'rockit/appState/externalChanges/reviewFailed',
                    'Could not review the external RO-Crate change: {0}',
                    error instanceof Error ? error.message : String(error),
                ))
                this.scheduleExternalMetadataCheck(5000)
                return
            }
        }
        const currentNormalized = this.normalizeCrate(this.appStateService.roCrate)
        if (normalized === currentNormalized) {
            this.lastKnownMetadataJson = normalized
            return
        }
        if (!this.appStateService.isRoCrateDirty(parsed)) {
            this.lastKnownMetadataJson = normalized
            return
        }

        if (action === 'off') {
            this.lastKnownMetadataJson = normalized
            return
        }

        if (action === 'auto') {
            this.messageService.info(
                nls.localize(
                    'rockit/appState/externalChanges/reloading',
                    'ro-crate-metadata.json changed outside the application. Reloading.',
                ),
            )
            await this.reloadExternalCrate(metadataUri)
            return
        }

        if (this.externalMetadataPromptInFlight === normalized) {
            return
        }

        this.externalMetadataPromptInFlight = normalized
        try {
            const reload = nls.localize('rockit/appState/externalChanges/reload', 'Reload')
            const alwaysReload = nls.localize(
                'rockit/appState/externalChanges/alwaysReload',
                'Always Reload',
            )
            const ignore = nls.localize('rockit/appState/externalChanges/ignore', 'Ignore')
            const choice = await this.messageService.info(
                nls.localize(
                    'rockit/appState/externalChanges/question',
                    'ro-crate-metadata.json changed outside the application. Reload changes?',
                ),
                reload,
                alwaysReload,
                ignore,
            )
            if (choice === alwaysReload) {
                await this.preferenceService.set(
                    ROCrateExternalChangeAction,
                    'auto',
                    PreferenceScope.User,
                )
            }
            if (choice === reload || choice === alwaysReload) {
                await this.reloadExternalCrate(metadataUri)
                return
            }
            if (choice === ignore) {
                await this.restoreCurrentRoCrateToDisk(
                    metadataUri,
                    nls.localize(
                        'rockit/appState/externalChanges/cannotIgnore',
                        'Cannot ignore external ro-crate-metadata.json changes because no RO-Crate is loaded.',
                    ),
                    nls.localize(
                        'rockit/appState/externalChanges/ignoreRestoreFailed',
                        'Failed to restore ro-crate-metadata.json after ignoring external changes.',
                    ),
                )
            }
        } finally {
            if (this.externalMetadataPromptInFlight === normalized) {
                this.externalMetadataPromptInFlight = undefined
            }
        }
    }

    protected async promptToRestoreInvalidMetadata(metadataUri: URI): Promise<void> {
        if (!this.appStateService.roCrate) {
            this.messageService.error(
                nls.localize(
                    'rockit/appState/externalChanges/parseFailed',
                    'ro-crate-metadata.json changed on disk but could not be parsed.',
                ),
            )
            return
        }
        if (this.invalidMetadataPromptInFlight) {
            return
        }

        this.invalidMetadataPromptInFlight = true
        try {
            const restore = nls.localize(
                'rockit/appState/externalChanges/restore',
                'Restore Last Valid Version',
            )
            const choice = await this.messageService.error(
                nls.localize(
                    'rockit/appState/externalChanges/invalidQuestion',
                    'ro-crate-metadata.json is invalid. Restore the last valid version from the app?',
                ),
                restore,
                nls.localize(
                    'rockit/appState/externalChanges/keepInvalid',
                    'Keep Invalid File',
                ),
            )
            if (choice === restore) {
                await this.restoreCurrentRoCrateToDisk(
                    metadataUri,
                    nls.localize(
                        'rockit/appState/externalChanges/cannotRestore',
                        'Cannot restore ro-crate-metadata.json because no valid RO-Crate is loaded.',
                    ),
                    nls.localize(
                        'rockit/appState/externalChanges/restoreFailed',
                        'Failed to restore ro-crate-metadata.json from the last valid version.',
                    ),
                )
            }
        } finally {
            this.invalidMetadataPromptInFlight = false
        }
    }

    protected async restoreCurrentRoCrateToDisk(
        metadataUri: URI,
        noCrateMessage: string,
        failureMessage: string,
    ): Promise<void> {
        const crate = this.appStateService.roCrate
        if (!crate) {
            this.messageService.warn(noCrateMessage)
            return
        }

        try {
            const approval = this.appStateService.roCrateApproval
            const previewUri = metadataUri.parent.resolve(RO_CRATE_PREVIEW_FILE)

            this.lastKnownMetadataJson = this.normalizeCrate(crate)
            await writeUtf8TextFile(this.fileService, metadataUri, JSON.stringify(crate, null, 2))
            await this.writeRoCrateApprovalFile(metadataUri, approval)
            await this.deleteLegacyRoCrateApprovalFile(metadataUri)
            const htmlContent = this.roCrateHtmlGenerator.generate(crate)
            await writeUtf8TextFile(this.fileService, previewUri, htmlContent)
        } catch (error) {
            console.error('Failed to restore RO-Crate metadata from app state:', error)
            this.messageService.error(failureMessage)
        }
    }

    protected async reloadExternalCrate(metadataUri: URI): Promise<void> {
        try {
            const crate = await this.loadRoCrateWithNormalization(metadataUri)
            // Structural damage is a load error, not an AI change awaiting approval.
            const approval = detectRoCrateStructuralErrors(crate).length > 0
                ? await this.loadRoCrateApprovalForMetadata(metadataUri)
                : await this.approvalForExternalCrateChange(metadataUri, crate)
            this.updateState(crate, false, approval, metadataUri)
            if (this.appStateService.isROCrateInvalid) {
                await this.refreshProfileList(undefined)
                await this.refreshCompleteProfile(undefined)
                void this.promptForStructuralRecovery(metadataUri)
                return
            }
            await this.refreshProfileList(crate)
            await this.refreshCompleteProfile(crate)
        } catch (error) {
            if (
                error instanceof RoCrateOpeningCancelledError ||
                error instanceof RoCrateOpeningDeferredError
            ) {
                return
            }
            console.error('Failed to reload RO-Crate after external change:', error)
            this.messageService.error(
                nls.localize(
                    'rockit/appState/externalChanges/reloadFailed',
                    'Failed to reload ro-crate-metadata.json after external change.',
                ),
            )
        }
    }

    protected async approvalForExternalCrateChange(
        metadataUri: URI,
        nextCrate: Record<string, any>,
    ): Promise<RoCrateApprovalFile | undefined> {
        if (metadataUri.scheme !== 'file') {
            // Remote changes come from the shared workspace, not from the local
            // AI mutation workflow. Adopt both remote files as the new trusted
            // baseline without manufacturing approval entries or writing an
            // approval sidecar back to the provider.
            return this.readRoCrateApprovalForMetadata(metadataUri)
        }
        return this.maintainApprovalForExternalCrateChange(metadataUri, nextCrate)
    }

    protected async maintainApprovalForExternalCrateChange(
        metadataUri: URI,
        nextCrate: Record<string, any>,
    ): Promise<RoCrateApprovalFile> {
        const changedProperties = collectRoCrateChangedProperties(
            this.appStateService.roCrate,
            nextCrate,
        )

        const existing = await this.loadRoCrateApprovalForMetadata(metadataUri)
        const nextApproval = maintainRoCrateApprovalFile(existing, changedProperties)

        await this.writeRoCrateApprovalFile(metadataUri, nextApproval)
        return nextApproval
    }

    protected async loadRoCrateApprovalForMetadata(
        metadataUri: URI,
    ): Promise<RoCrateApprovalFile | undefined> {
        const approvalUri = this.getRoCrateApprovalUri(metadataUri)
        const approval = await this.readRoCrateApprovalFile(approvalUri)
        if (approval) {
            await this.deleteLegacyRoCrateApprovalFile(metadataUri)
            return approval
        }

        const legacyApprovalUri = this.getLegacyRoCrateApprovalUri(metadataUri)
        const legacyApproval = await this.readRoCrateApprovalFile(legacyApprovalUri)
        if (!legacyApproval) {
            return undefined
        }

        await this.writeRoCrateApprovalFile(metadataUri, legacyApproval)
        await this.deleteLegacyRoCrateApprovalFile(metadataUri)
        return legacyApproval
    }

    protected async readRoCrateApprovalForMetadata(
        metadataUri: URI,
    ): Promise<RoCrateApprovalFile | undefined> {
        const approval = await this.readRoCrateApprovalFile(
            this.getRoCrateApprovalUri(metadataUri),
        )
        if (approval) {
            return approval
        }
        return this.readRoCrateApprovalFile(
            this.getLegacyRoCrateApprovalUri(metadataUri),
        )
    }

    protected getRoCrateApprovalUri(metadataUri: URI): URI {
        return metadataUri.parent.resolve(RO_CRATE_APPROVAL_FILE)
    }

    protected getLegacyRoCrateApprovalUri(metadataUri: URI): URI {
        return metadataUri.parent.resolve(RO_CRATE_APPROVAL_FILE_NAME)
    }

    protected async writeRoCrateApprovalFile(
        metadataUri: URI,
        approval: RoCrateApprovalFile | undefined,
    ): Promise<void> {
        const approvalUri = this.getRoCrateApprovalUri(metadataUri)
        const approvalDirUri = approvalUri.parent
        if (!(await this.fileService.exists(approvalDirUri))) {
            await this.fileService.createFolder(approvalDirUri)
        }
        await writeUtf8TextFile(this.fileService, approvalUri, JSON.stringify(approval ?? [], null, 2))
    }

    protected async deleteLegacyRoCrateApprovalFile(metadataUri: URI): Promise<void> {
        const legacyApprovalUri = this.getLegacyRoCrateApprovalUri(metadataUri)
        try {
            if (await this.fileService.exists(legacyApprovalUri)) {
                await this.fileService.delete(legacyApprovalUri)
            }
        } catch (error) {
            console.warn('Failed to remove legacy root-level ro-crate-approval.json:', error)
        }
    }

    protected async deleteRoCrateApprovalFiles(metadataUri: URI): Promise<void> {
        const approvalUris = [
            this.getRoCrateApprovalUri(metadataUri),
            this.getLegacyRoCrateApprovalUri(metadataUri),
        ]

        for (const approvalUri of approvalUris) {
            try {
                if (await this.fileService.exists(approvalUri)) {
                    await this.fileService.delete(approvalUri)
                }
            } catch (error) {
                console.warn('Failed to remove ro-crate-approval.json:', error)
            }
        }
    }

    protected async readRoCrateApprovalFile(
        approvalUri: URI,
    ): Promise<RoCrateApprovalFile | undefined> {
        try {
            const exists = await this.fileService.exists(approvalUri)
            if (!exists) {
                return undefined
            }
            const content = await this.fileService.read(approvalUri)
            const parsed = JSON.parse(content.value)
            return parseRoCrateApprovalFile(parsed)
        } catch (error) {
            console.warn('Failed to read ro-crate-approval.json:', error)
            return undefined
        }
    }

    protected normalizeCrate(
        crate: Record<string, any> | undefined,
    ): string | undefined {
        if (!crate) {
            return undefined
        }
        try {
            return JSON.stringify(crate)
        } catch (error) {
            console.warn('Failed to normalize RO-Crate metadata:', error)
            return undefined
        }
    }

    protected async refreshCompleteProfile(
        crate: Record<string, any> | undefined,
    ): Promise<void> {
        if (!crate) {
            this.appStateService.completeProfile = this.cloneProfile(
                this.initialProfileTemplate,
            )
            return
        }

        const baseProfile =
            this.cloneProfile(this.initialProfileTemplate) ?? this.createEmptyProfile()

        const profileList = this.appStateService.profileList
        if (!profileList || profileList.length === 0) {
            this.appStateService.completeProfile = baseProfile
            return
        }

        let mergedProfile = baseProfile

        for (const entry of profileList) {
            const conformsToUrl = (entry?.id ?? '').trim()
            if (!conformsToUrl) {
                continue
            }

            const convertedContent = entry?.content

            try {
                if (convertedContent) {
                    mergedProfile = await this.profileManagerService.getMergedProfile(
                        crate,
                        convertedContent,
                        mergedProfile,
                        conformsToUrl,
                    )
                } else {
                    console.warn('Invalid profile content for conformsTo URL:', conformsToUrl)
                }
            } catch (error) {
                console.warn('Failed to merge profile for conformsTo URL:', conformsToUrl, error)
            }
        }

        this.appStateService.completeProfile = mergedProfile
    }

    protected watchSchemaChanges(): void {
        this.profileManagerService.onDidChangeProfiles(() => {
            this.schemasByConformsToCache = undefined
            this.schemasByConformsToCachePromise = undefined
            this.convertedProfileContentCache.clear()
            void this.refreshProfileList(this.appStateService.roCrate)
            void this.refreshCompleteProfile(this.appStateService.roCrate)
        })
    }

    protected watchAppStateCrateChanges(): void {
        this.appStateService.onDidChangeSelector((s) => s.roCrate)((crate) => {
            this.handleAppStateCrateChange(crate)
        })
    }

    protected handleAppStateCrateChange(crate: Record<string, any> | undefined): void {
        const nextKey = this.buildConformsToKey(crate)
        if (nextKey === this.lastObservedConformsToKey) {
            return
        }

        this.lastObservedConformsToKey = nextKey
        this.pendingAppStateProfileRefreshCrate = crate

        if (this.pendingAppStateProfileRefresh) {
            clearTimeout(this.pendingAppStateProfileRefresh)
        }

        this.pendingAppStateProfileRefresh = setTimeout(() => {
            this.pendingAppStateProfileRefresh = undefined
            const next = this.pendingAppStateProfileRefreshCrate
            void (async () => {
                try {
                    await this.updateProfileListIncrementally(next)
                    await this.refreshCompleteProfile(next)
                } catch (error) {
                    console.error(
                        'Failed to refresh profile list after RO-Crate change in AppState',
                        error,
                    )
                }
            })()
        }, 200)
    }

    protected buildConformsToKey(crate: Record<string, any> | undefined): string {
        if (!crate) {
            return ''
        }

        const ids = this.extractAllConformsToIds(crate)
            .map((id) => (typeof id === 'string' ? id.trim() : ''))
            .filter((id) => id.length !== 0 && !this.isBuiltInRoCrateConformsTo(id))
            .sort()

        return ids.join('|')
    }

    protected async loadSchemasByConformsTo(): Promise<Map<string, any>> {
        if (this.schemasByConformsToCache) {
            return this.schemasByConformsToCache
        }
        if (this.schemasByConformsToCachePromise) {
            return this.schemasByConformsToCachePromise
        }

        this.schemasByConformsToCachePromise = this.loadSchemasByConformsToUncached()
        try {
            this.schemasByConformsToCache = await this.schemasByConformsToCachePromise
            return this.schemasByConformsToCache
        } finally {
            this.schemasByConformsToCachePromise = undefined
        }
    }

    protected async loadSchemasByConformsToUncached(): Promise<Map<string, any>> {
        const allProfiles = await this.profileManagerService.loadAllProfiles()
        const byConformsTo = new Map<string, any>()
        for (const profile of allProfiles) {
            const conformsTo = (profile?.conformsTo ?? '').trim()
            if (!conformsTo || byConformsTo.has(conformsTo)) {
                continue
            }
            byConformsTo.set(conformsTo, profile)
        }
        return byConformsTo
    }

    protected async getCachedConvertedProfileContent(convertedPath: string): Promise<any> {
        const normalizedPath = typeof convertedPath === 'string' ? convertedPath.trim() : ''
        if (!normalizedPath) {
            return undefined
        }
        const locale = String(
            nls.localization?.languageId ?? nls.locale ?? nls.defaultLocale ?? 'en',
        ).toLowerCase()
        const key = `${locale}:${normalizedPath}`
        if (this.convertedProfileContentCache.has(key)) {
            return this.convertedProfileContentCache.get(key)
        }
        const content = await this.profileManagerService.getConvertedProfileContent(normalizedPath)
        this.convertedProfileContentCache.set(key, content)
        return content
    }

    protected isBuiltInRoCrateConformsTo(id: string): boolean {
        return /^https:\/\/w3id\.org\/ro\/crate\/[\d.]+\/?$/i.test(id.trim())
    }

    protected async updateProfileListIncrementally(
        crate: Record<string, any> | undefined,
    ): Promise<void> {
        if (!crate) {
            this.appStateService.profileList = undefined
            return
        }

        const nextIds = this.extractAllConformsToIds(crate)
            .map((id) => (typeof id === 'string' ? id.trim() : ''))
            .filter((id) => id.length !== 0 && !this.isBuiltInRoCrateConformsTo(id))

        const nextUnique = Array.from(new Set(nextIds)).sort()

        if (nextUnique.length === 0) {
            this.appStateService.profileList = undefined
            return
        }

        const prevList = Array.isArray(this.appStateService.profileList)
            ? this.appStateService.profileList
            : []

        const prevById = new Map<
            string,
            { id: string; content: Record<string, any> | undefined; flag: string }
        >()
        for (const item of prevList as any[]) {
            const id = typeof item?.id === 'string' ? item.id.trim() : ''
            if (id) {
                prevById.set(id, item)
            }
        }

        const missingIds: string[] = []
        const nextList: Array<{
            id: string
            content: Record<string, any> | undefined
            flag: string
        }> = []

        for (const id of nextUnique) {
            const existing = prevById.get(id)
            if (existing?.content) {
                nextList.push({
                    id,
                    content: existing.content,
                    flag: typeof (existing as any).flag === 'string' ? (existing as any).flag : '',
                })
                continue
            }
            missingIds.push(id)
        }

        if (missingIds.length !== 0) {
            const schemasByConformsTo = await this.loadSchemasByConformsTo()
            const loadedMissing = await Promise.all(
                missingIds.map(async (id) => {
                    const matchingSchema = schemasByConformsTo.get(id)
                    if (!matchingSchema) {
                        console.warn('No schema found for conformsTo URL:', id)
                        return undefined
                    }
                    try {
                        const convertedContent = await this.getCachedConvertedProfileContent(
                            matchingSchema.files.convertedPath,
                        )
                        if (!convertedContent) {
                            console.warn('Invalid profile content for conformsTo URL:', id)
                            return undefined
                        }
                        return {
                            id,
                            content: convertedContent,
                            flag: '',
                        }
                    } catch (error) {
                        console.warn('Failed to load profile for conformsTo URL:', id, error)
                        return undefined
                    }
                }),
            )
            for (const loadedItem of loadedMissing) {
                if (loadedItem) {
                    nextList.push(loadedItem)
                }
            }
        }

        this.appStateService.updateState(() => ({
            profileList: nextList.length ? nextList : undefined,
        }))
    }

    protected async refreshProfileList(
        crate: Record<string, any> | undefined,
    ): Promise<void> {
        if (!crate) {
            this.appStateService.profileList = undefined
            return
        }

        const conformsToIds = this.extractAllConformsToIds(crate)
            .filter((id) => !this.isBuiltInRoCrateConformsTo(id))
        if (conformsToIds.length === 0) {
            this.appStateService.profileList = undefined
            return
        }

        const schemasByConformsTo = await this.loadSchemasByConformsTo()
        const profileListItems: Array<{
            id: string
            content: Record<string, any> | undefined
            flag: string
        }> = []

        const loadedProfiles = await Promise.all(
            conformsToIds.map(async (conformsToUrl) => {
                const matchingSchema = schemasByConformsTo.get(conformsToUrl)
                if (!matchingSchema) {
                    console.warn('No schema found for conformsTo URL:', conformsToUrl)
                    if (conformsToUrl.includes('schema')) {
                        return {
                            id: conformsToUrl,
                            content: undefined,
                            flag: 'missing',
                        }
                    }
                    return undefined
                }
                try {
                    const convertedContent = await this.getCachedConvertedProfileContent(
                        matchingSchema.files.convertedPath,
                    )
                    if (!convertedContent) {
                        console.warn('Invalid profile content for conformsTo URL:', conformsToUrl)
                        return undefined
                    }
                    return {
                        id: conformsToUrl,
                        content: convertedContent,
                        flag: '',
                    }
                } catch (error) {
                    console.warn('Failed to load profile for conformsTo URL:', conformsToUrl, error)
                    return undefined
                }
            }),
        )

        for (const loadedProfile of loadedProfiles) {
            if (!loadedProfile) {
                continue
            }
            profileListItems.push(loadedProfile)
        }

        this.appStateService.updateState(() => ({
            profileList: profileListItems.length ? profileListItems : undefined,
        }))
    }

    protected extractAllConformsToIds(crate: Record<string, any>): string[] {
        const rawGraph = crate?.['@graph']
        const graph = Array.isArray(rawGraph) ? rawGraph : []
        const ids = new Set<string>()

        const pushId = (val: any) => {
            if (!val) return
            if (typeof val === 'string') {
                const t = val.trim()
                if (t) ids.add(t)
                return
            }
            if (typeof val === 'object') {
                const idVal = (val as any)['@id'] ?? (val as any).id
                if (typeof idVal === 'string') {
                    const t = idVal.trim()
                    if (t) ids.add(t)
                }
            }
        }

        for (const entry of graph) {
            if (!entry || typeof entry !== 'object') continue
            const value: any = (entry as any).conformsTo
            if (Array.isArray(value)) {
                for (const v of value) pushId(v)
            } else {
                pushId(value)
            }
        }

        return Array.from(ids)
    }

    protected cloneProfile(
        profile: Record<string, any> | undefined,
    ): Record<string, any> | undefined {
        if (!profile) return undefined
        try {
            return JSON.parse(JSON.stringify(profile))
        } catch {
            return undefined
        }
    }

    protected createEmptyProfile(): Record<string, any> {
        return { classes: {}, layouts: [], localisation: {} }
    }

    protected async syncIgnoredEntriesFromWorkspace(rootUri: URI): Promise<void> {
        const ignoredUri = rootUri.resolve(ROCKIT_IGNORE_DIR).resolve(ROCKIT_IGNORE_FILE)
        const current = await this.readIgnoredEntries(ignoredUri)
        const next = this.withDefaultIgnoredEntries(current)
        this.appStateService.ignoreList = next.length ? next : undefined
        this.appStateService.setIgnoreListSnapshot(next.length ? next : undefined)
    }

    protected async readIgnoredEntries(ignoreFileUri: URI): Promise<string[]> {
        try {
            const content = await this.fileService.read(ignoreFileUri)
            const text = `${content.value ?? ''}`
            return text
                .split(/\r?\n/g)
                .map((line) => this.normalizeIgnoredEntry(line))
                .filter((line): line is string => Boolean(line))
        } catch {
            return []
        }
    }

    protected withDefaultIgnoredEntries(entries: readonly string[]): string[] {
        const normalizedEntries = entries
            .map((entry) => this.normalizeIgnoredEntry(entry))
            .filter((entry): entry is string => Boolean(entry))

        const defaults = DEFAULT_IGNORED_ENTRIES.map((entry) =>
            this.normalizeIgnoredEntry(entry),
        ).filter((entry): entry is string => Boolean(entry))

        const existingPositive = new Set(
            normalizedEntries.filter((entry) => !entry.startsWith('!')),
        )
        const missingDefaults = defaults.filter((entry) => !existingPositive.has(entry))
        if (!missingDefaults.length) {
            return normalizedEntries
        }
        return [...missingDefaults, ...normalizedEntries]
    }

    protected normalizeIgnoredEntry(value: string): string | undefined {
        const trimmed = (value || '').trim()
        if (!trimmed || trimmed.startsWith('#')) {
            return undefined
        }

        const negated = trimmed.startsWith('!')
        let normalized = negated ? trimmed.slice(1) : trimmed
        normalized = normalized.replace(/\\/g, '/')
        normalized = normalized.replace(/^\.\//, '')
        normalized = normalized.replace(/^\/+/, '')
        normalized = normalized.replace(/\/{2,}/g, '/')
        const isDirectory = normalized.endsWith('/')
        if (isDirectory) {
            normalized = normalized.replace(/\/+$/, '')
        }
        if (!normalized) {
            return undefined
        }
        return `${negated ? '!' : ''}${normalized}${isDirectory ? '/' : ''}`.toLowerCase()
    }
}
