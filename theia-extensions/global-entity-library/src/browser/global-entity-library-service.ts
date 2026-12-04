// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { Emitter, type Event, MessageService, nls } from '@theia/core/lib/common'
import type { URI } from '@theia/core/lib/common/uri'
import type { FrontendApplicationContribution } from '@theia/core/lib/browser'
import { ConfirmDialog } from '@theia/core/lib/browser/dialogs'
import { WorkspaceService } from '@theia/workspace/lib/browser'
import { FileService } from '@theia/filesystem/lib/browser/file-service'
import { inject, injectable } from '@theia/core/shared/inversify'
import { AppStateService } from 'app-state/lib/browser/state/app-state-service'
import { findDuplicateRoCrateIds } from 'app-state/lib/common/duplicate-ro-crate-ids'
import {
    getPrimaryEntityType,
    isSupportedGlobalEntityType,
    withDefaultDisplayName,
    type SupportedGlobalEntityType,
} from './global-entity-library-store'
import { GlobalEntityLibraryStore } from './global-entity-library-store'
import { GlobalEntityMappingStore } from './global-entity-mapping-store'
import { GlobalEntityImportSettings } from './global-entity-import-settings'
import type {
    GlobalEntityCollection,
    GlobalEntityMapping,
    GlobalEntityMappingEntry,
    GlobalEntityRecord,
} from './global-entity-library-types'

interface MappingTarget {
    type: SupportedGlobalEntityType
    recordId: string
}

interface PendingMapping extends MappingTarget {
    metadataEtag: string | undefined
    libraryBaseline?: string
}

const RECONCILE_DELAY_MS = 150

const newRecordId = (): string => {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID()
    }
    return `global-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

const compactHash = (value: unknown): string => {
    let first = 0x811c9dc5
    let second = 0x9e3779b9

    const addText = (text: string): void => {
        for (let index = 0; index < text.length; index += 1) {
            const code = text.charCodeAt(index)
            first = Math.imul(first ^ code, 0x01000193)
            second = Math.imul(second ^ code, 0x85ebca6b)
        }
    }

    const visit = (item: unknown): void => {
        if (item === null) {
            addText('null;')
        } else if (Array.isArray(item)) {
            addText('[')
            item.forEach(visit)
            addText(']')
        } else if (typeof item === 'object') {
            addText('{')
            const record = item as Record<string, unknown>
            for (const key of Object.keys(record).sort()) {
                addText(`${key.length}:${key}=`)
                visit(record[key])
            }
            addText('}')
        } else {
            const text = String(item)
            addText(`${typeof item}:${text.length}:${text};`)
        }
    }

    visit(value)
    return `${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}`
}

const withoutEntityReferences = (value: unknown): unknown => {
    if (Array.isArray(value)) {
        const items = value
            .map(withoutEntityReferences)
            .filter(item => item !== undefined)
        return items.length ? items : undefined
    }
    if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>
        if (typeof record['@id'] === 'string') return undefined
        const result: Record<string, unknown> = {}
        for (const [key, child] of Object.entries(record)) {
            const normalized = withoutEntityReferences(child)
            if (normalized !== undefined) result[key] = normalized
        }
        return Object.keys(result).length ? result : undefined
    }
    return value
}

@injectable()
export class GlobalEntityLibraryService implements FrontendApplicationContribution {
    @inject(AppStateService)
    protected readonly appStateService: AppStateService

    @inject(WorkspaceService)
    protected readonly workspaceService: WorkspaceService

    @inject(FileService)
    protected readonly fileService: FileService

    @inject(GlobalEntityLibraryStore)
    protected readonly store: GlobalEntityLibraryStore

    @inject(GlobalEntityMappingStore)
    protected readonly mappingStore: GlobalEntityMappingStore

    @inject(GlobalEntityImportSettings)
    protected readonly importSettings: GlobalEntityImportSettings

    @inject(MessageService)
    protected readonly messageService: MessageService

    protected collection: GlobalEntityCollection = {}
    protected mapping: GlobalEntityMapping = {}
    protected readonly recordHashById = new Map<string, string>()
    protected readonly uniqueRecordIdByTypeAndHash = new Map<string, string | null>()
    protected readonly mappingByEntityId = new Map<string, MappingTarget>()
    protected initialized = false
    protected initialization?: Promise<void>
    protected mappingRootKey?: string
    protected reconcileTimer?: number
    protected operationQueue: Promise<void> = Promise.resolve()
    private layoutReady = false
    private importSetting?: { rootKey: string; enabled: boolean | undefined }
    private importPrompt?: { rootKey: string; dialog: ConfirmDialog }
    private pendingMappingRoot?: string
    private readonly pendingMappings = new Map<string, PendingMapping>()
    private metadataChangeCount = 0

    protected readonly collectionChangedEmitter = new Emitter<GlobalEntityCollection>()
    readonly onDidChangeCollection: Event<GlobalEntityCollection> = this.collectionChangedEmitter.event
    private readonly automaticImportChanged = new Emitter<void>()
    readonly onDidChangeAutomaticImport = this.automaticImportChanged.event

    onDidInitializeLayout(): void {
        this.layoutReady = true
        this.appStateService.onDidChangeSelector(state =>
            state.roCrate ? this.appStateService.roCrateMetadataUri : undefined,
        )(
            () => this.handleWorkspaceChange(),
        )
        this.fileService.onDidFilesChange((event) => {
            const root = this.getCrateRoot()
            if (root && event.contains(root.resolve('ro-crate-metadata.json'))) {
                this.metadataChangeCount += 1
                this.scheduleReconcile()
            }
        })
        this.workspaceService.onWorkspaceChanged(() => this.handleWorkspaceChange())
        this.workspaceService.onWorkspaceLocationChanged(() => this.handleWorkspaceChange())
        this.scheduleReconcile()
    }

    canToggleAutomaticImport(): boolean {
        return this.getCrateRoot() !== undefined
    }

    isAutomaticImportEnabled(): boolean {
        return this.importSetting?.enabled === true &&
            this.importSetting.rootKey === this.getCrateRoot()?.toString()
    }

    async toggleAutomaticImport(): Promise<void> {
        const root = this.getCrateRoot()
        if (!root) return
        try {
            await this.runSerialized(async () => {
                const enabled = await this.importSettings.load(root)
                await this.applyImportSetting(root, enabled !== true)
            })
        } catch (error) {
            this.reportImportSettingError(error)
        }
    }

    private getCrateRoot(): URI | undefined {
        const root = this.workspaceService.tryGetRoots()?.[0]?.resource
        if (root && this.appStateService.roCrate &&
            this.appStateService.roCrateMetadataUri === root.resolve('ro-crate-metadata.json').toString()) {
            return root
        }
        return undefined
    }

    private handleWorkspaceChange(): void {
        const rootKey = this.getCrateRoot()?.toString()
        if (this.pendingMappingRoot !== rootKey) {
            this.pendingMappings.clear()
            this.pendingMappingRoot = rootKey
        }
        const prompt = this.importPrompt
        if (prompt && prompt.rootKey !== rootKey) {
            this.importPrompt = undefined
            prompt.dialog.close()
        }
        if (this.importSetting?.rootKey !== rootKey) {
            this.setImportSetting(undefined)
        }
        this.scheduleReconcile()
    }

    private promptForAutomaticImport(root: URI): void {
        if (!this.layoutReady || this.importPrompt) return
        const dialog = new ConfirmDialog({
            title: nls.localize('rockit/globalEntities/importTitle', 'Add reusable entities to the Global Entity Library?'),
            msg: nls.localize(
                'rockit/globalEntities/importPrompt',
                'Allow RocKIT to copy existing and future reusable entities from this workspace into the Global Entity Library? Files, datasets, and description records are excluded. Stored entities will be available in other workspaces.',
            ),
            ok: nls.localize('rockit/globalEntities/importYes', 'Yes, enable'),
            cancel: nls.localize('rockit/globalEntities/importNo', 'No'),
        })
        const prompt = { rootKey: root.toString(), dialog }
        this.importPrompt = prompt
        void dialog.open()
            .then((result) => this.runSerialized(async () => {
                if (this.importPrompt === prompt && await this.importSettings.load(root) === undefined) {
                    await this.applyImportSetting(root, result === true)
                }
            }))
            .catch(error => this.reportImportSettingError(error))
            .finally(() => {
                if (this.importPrompt === prompt) this.importPrompt = undefined
            })
    }

    private async applyImportSetting(root: URI, enabled: boolean): Promise<void> {
        const rootKey = root.toString()
        if (rootKey !== this.getCrateRoot()?.toString()) return
        await this.importSettings.save(root, enabled)
        this.setImportSetting(rootKey, enabled)
        if (enabled && rootKey === this.getCrateRoot()?.toString()) {
            await this.reconcileCurrentCrate()
        }
    }

    private setImportSetting(rootKey: string | undefined, enabled?: boolean): void {
        if (this.importSetting?.rootKey === rootKey && this.importSetting?.enabled === enabled) return
        this.importSetting = rootKey === undefined ? undefined : { rootKey, enabled }
        this.automaticImportChanged.fire()
    }

    private reportImportSettingError(error: unknown): void {
        console.error('[GlobalEntityLibrary] Could not update automatic import:', error)
        void this.messageService.error(nls.localize(
            'rockit/globalEntities/importSettingFailed',
            'Could not update the workspace setting for automatic global entity import.',
        ))
    }

    async getCollection(): Promise<GlobalEntityCollection> {
        return this.runSerialized(async () => {
            await this.ensureInitialized()
            if (this.reconcileTimer !== undefined) {
                window.clearTimeout(this.reconcileTimer)
                this.reconcileTimer = undefined
            }
            await this.ensureCurrentMapping(this.getCrateRoot())
            await this.reconcileCurrentCrate()
            return this.collection
        })
    }

    async findEntitiesForCrate(params: {
        type?: string | string[]
        queryString?: string
    }): Promise<{ documents: Record<string, unknown>[] }> {
        const collection = await this.getCollection()
        const graph = this.appStateService.roCrate?.['@graph'] ?? []
        const entityIds = new Set<string>(graph.map((entity: Record<string, unknown>) => String(entity['@id'])))
        const pendingIds = new Map<string, string>()
        if (this.pendingMappingRoot === this.getCrateRoot()?.toString()) {
            for (const [id, target] of this.pendingMappings) {
                if (entityIds.has(id)) pendingIds.set(target.recordId, id)
            }
        }
        const requestedTypes = Array.isArray(params.type) ? params.type : [params.type ?? 'ANY']
        const query = (params.queryString ?? '').trim().toLocaleLowerCase()
        const documents: Record<string, unknown>[] = []
        for (const [type, records] of Object.entries(collection)) {
            if (!requestedTypes.includes('ANY') && !requestedTypes.includes(type)) continue
            for (const record of records) {
                const mappedId = pendingIds.get(record.recordId) ??
                    this.mapping[type]?.[record.recordId]?.entityIds.find(id => entityIds.has(id))
                let entityId = mappedId ?? `#global-${record.recordId}`
                if (!mappedId && entityIds.has(entityId)) entityId = `#global-${newRecordId()}`
                const entity = structuredClone(record.entity)
                const searchText = [record.recordId, mappedId ?? '', ...Object.values(entity)]
                    .join(' ').toLocaleLowerCase()
                if (query && !searchText.includes(query)) continue
                documents.push({ ...entity, '@id': entityId, globalRecordId: record.recordId })
            }
        }
        return { documents }
    }

    async mapAddedEntity(params: { recordId: string; entityId: string }): Promise<void> {
        const root = this.getCrateRoot()
        if (!root) return
        const wasDirty = this.appStateService.dirty
        const metadataChangeCount = this.metadataChangeCount
        return this.runSerialized(async () => {
            await this.ensureInitialized()
            if (root.toString() !== this.getCrateRoot()?.toString()) return
            const source = this.appStateService.roCrate?.['@graph']?.find(
                (entity: Record<string, unknown>) => entity['@id'] === params.entityId,
            )
            if (!source) return
            const type = this.getSupportedType(source)
            if (!type || !this.collection[type]?.some(record => record.recordId === params.recordId)) return
            const libraryHash = this.recordHashById.get(params.recordId)
            const saved = await this.readSavedCrate(root)
            if (root.toString() !== this.getCrateRoot()?.toString()) return
            this.pendingMappingRoot = root.toString()
            this.pendingMappings.set(params.entityId, {
                type,
                recordId: params.recordId,
                metadataEtag: wasDirty && metadataChangeCount === this.metadataChangeCount ? saved?.etag : undefined,
                libraryBaseline: libraryHash === this.hashRecord(this.projectEntity(source, type))
                    ? libraryHash
                    : undefined,
            })
            await this.reconcileCurrentCrate()
        })
    }

    async saveRecord(record: GlobalEntityRecord): Promise<GlobalEntityCollection> {
        return this.runSerialized(async () => {
            await this.ensureInitialized()
            const type = getPrimaryEntityType(record.entity)
            if (!isSupportedGlobalEntityType(type)) {
                throw new Error(`Unsupported global entity type: ${type}`)
            }

            this.removeRecordFromCollection(record.recordId)
            const normalized: GlobalEntityRecord = {
                recordId: record.recordId,
                entity: {
                    ...withDefaultDisplayName(record.entity, type),
                    '@type': [type],
                },
                relationships: record.relationships ?? {},
            }
            ;(this.collection[type] ??= []).push(normalized)
            await this.persistCollection()
            return this.collection
        })
    }

    async deleteRecords(recordIds: string[]): Promise<GlobalEntityCollection> {
        return this.runSerialized(async () => {
            await this.ensureInitialized()
            const deletedIds = new Set(recordIds)
            for (const recordId of deletedIds) this.removeRecordFromCollection(recordId)
            for (const records of Object.values(this.collection)) {
                for (const record of records) {
                    const relationships = Object.fromEntries(
                        Object.entries(record.relationships ?? {})
                            .map(([property, targets]) => [
                                property,
                                targets.filter(target => !deletedIds.has(target)),
                            ])
                            .filter(([, targets]) => (targets as string[]).length),
                    )
                    record.relationships = relationships
                }
            }
            await this.persistCollection()
            return this.collection
        })
    }

    protected async ensureInitialized(): Promise<void> {
        if (this.initialized) return
        if (!this.initialization) {
            this.initialization = (async () => {
                this.collection = await this.store.load()
                this.rebuildRecordIndexes()
                this.initialized = true
                this.collectionChangedEmitter.fire(this.collection)
            })().catch(error => {
                this.initialization = undefined
                throw error
            })
        }
        await this.initialization
    }

    protected scheduleReconcile(): void {
        if (this.reconcileTimer !== undefined) window.clearTimeout(this.reconcileTimer)
        this.reconcileTimer = window.setTimeout(() => {
            this.reconcileTimer = undefined
            void this.runSerialized(async () => {
                await this.reconcileCurrentCrate()
            }).catch(error => console.error('[GlobalEntityLibrary] Reconciliation failed:', error))
        }, RECONCILE_DELAY_MS)
    }

    protected async ensureCurrentMapping(root: URI | undefined): Promise<void> {
        const rootKey = root?.toString()
        if (this.mappingRootKey !== rootKey) {
            this.mapping = await this.mappingStore.load(root)
            this.mappingRootKey = rootKey
            this.rebuildMappingIndex()
        }
    }

    protected async reconcileCurrentCrate(): Promise<void> {
        const root = this.getCrateRoot()
        if (!root) {
            this.setImportSetting(undefined)
            return
        }
        const rootKey = root.toString()
        let enabled: boolean | undefined
        try {
            enabled = await this.importSettings.load(root)
        } catch (error) {
            this.setImportSetting(rootKey, false)
            console.error('[GlobalEntityLibrary] Could not read the workspace import setting:', error)
            return
        }
        if (rootKey !== this.getCrateRoot()?.toString()) return
        this.setImportSetting(rootKey, enabled)
        if (enabled !== true) {
            if (enabled === undefined) this.promptForAutomaticImport(root)
            if (!this.pendingMappings.size) return
        }

        await this.ensureInitialized()
        await this.ensureCurrentMapping(root)
        const saved = await this.readSavedCrate(root)
        if (rootKey !== this.getCrateRoot()?.toString() || !saved?.graph.length) return
        const { graph, etag } = saved

        let collectionChanged = false
        const completedMappings = this.pendingMappingRoot === rootKey
            ? this.applySavedMappings(graph, etag)
            : []
        let mappingChanged = completedMappings.length > 0
        for (const source of enabled === true ? graph : []) {
            const entityId = typeof source['@id'] === 'string' ? source['@id'].trim() : ''
            const type = this.getSupportedType(source)
            if (!entityId || entityId === 'ro-crate-metadata.json' || !type) continue

            const record = this.projectEntity(source, type)
            const hash = this.hashRecord(record)
            let mapped = this.mappingByEntityId.get(entityId)
            if (mapped && !this.recordHashById.has(mapped.recordId)) {
                this.unlinkEntityId(mapped, entityId)
                mappingChanged = true
                mapped = undefined
            }
            if (mapped) {
                const link = this.mapping[mapped.type]?.[mapped.recordId]
                const globalRecordHash = this.recordHashById.get(mapped.recordId)
                if (!link || !globalRecordHash || hash === link.lastSyncedHash) continue

                if (globalRecordHash === link.lastSyncedHash) {
                    this.replaceRecord(mapped.type, { ...record, recordId: mapped.recordId })
                    link.lastSyncedHash = hash
                    collectionChanged = true
                    mappingChanged = true
                } else {
                    this.unlinkEntityId(mapped, entityId)
                    const created = { ...record, recordId: newRecordId() }
                    ;(this.collection[type] ??= []).push(created)
                    this.addMapping(type, created.recordId, entityId, hash)
                    collectionChanged = true
                    mappingChanged = true
                }
                this.rebuildRecordIndexes()
                continue
            }

            const matchedRecordId = this.uniqueRecordIdByTypeAndHash.get(`${type}\n${hash}`)
            const recordId = typeof matchedRecordId === 'string' ? matchedRecordId : newRecordId()
            if (typeof matchedRecordId !== 'string') {
                ;(this.collection[type] ??= []).push({ ...record, recordId })
                this.rebuildRecordIndexes()
                collectionChanged = true
            }
            this.addMapping(type, recordId, entityId, hash)
            mappingChanged = true
        }

        if (collectionChanged) await this.persistCollection()
        if (mappingChanged) {
            await this.mappingStore.save(root, this.mapping)
            for (const entityId of completedMappings) this.pendingMappings.delete(entityId)
        }
    }

    private async readSavedCrate(root: URI): Promise<{
        graph: Record<string, unknown>[]
        etag: string
    } | undefined> {
        try {
            const content = await this.fileService.readFile(root.resolve('ro-crate-metadata.json'))
            const crate = JSON.parse(content.value.toString().replace(/^\uFEFF/, ''))
            if (!Array.isArray(crate?.['@graph']) || findDuplicateRoCrateIds(crate).length) return undefined
            const graph = (crate['@graph'] as unknown[]).filter(
                (entry): entry is Record<string, unknown> =>
                    !!entry && typeof entry === 'object' && !Array.isArray(entry),
            )
            return { graph, etag: content.etag }
        } catch {
            // A missing, invalid, or partially written metadata file cannot be synchronized.
            return undefined
        }
    }

    private applySavedMappings(graph: Record<string, unknown>[], etag: string): string[] {
        if (!this.pendingMappings.size) return []
        const savedById = new Map(graph.map(entity => [entity['@id'], entity]))
        const currentIds = new Set(
            this.appStateService.roCrate?.['@graph']?.map((entity: Record<string, unknown>) => entity['@id']),
        )
        const completed: string[] = []
        for (const [entityId, target] of this.pendingMappings) {
            const source = savedById.get(entityId)
            if (!currentIds.has(entityId) && target.metadataEtag === etag) {
                this.pendingMappings.delete(entityId)
                continue
            }
            if (!source || target.metadataEtag === etag || this.getSupportedType(source) !== target.type ||
                !this.collection[target.type]?.some(record => record.recordId === target.recordId)) continue
            const previous = this.mappingByEntityId.get(entityId)
            if (previous) this.unlinkEntityId(previous, entityId)
            this.addMapping(
                target.type,
                target.recordId,
                entityId,
                target.libraryBaseline ?? this.hashRecord(this.projectEntity(source, target.type)),
            )
            completed.push(entityId)
        }
        return completed
    }

    protected projectEntity(
        source: Record<string, unknown>,
        type: SupportedGlobalEntityType,
    ): Omit<GlobalEntityRecord, 'recordId'> {
        const entity: Record<string, unknown> = { '@type': [type] }
        for (const [property, value] of Object.entries(source)) {
            if (property === '@id' || property === '@reverse' || property === '@type') continue
            const normalized = withoutEntityReferences(value)
            if (normalized !== undefined) entity[property] = normalized
        }
        return { entity: withDefaultDisplayName(entity, type), relationships: {} }
    }

    protected getSupportedType(entity: Record<string, unknown>): SupportedGlobalEntityType | undefined {
        const raw = entity['@type']
        const types = Array.isArray(raw) ? raw : [raw]
        if (types.some(type => typeof type === 'string' && !isSupportedGlobalEntityType(type))) {
            return undefined
        }
        return types.find((type): type is SupportedGlobalEntityType =>
            typeof type === 'string' && isSupportedGlobalEntityType(type),
        )
    }

    protected hashRecord(record: Pick<GlobalEntityRecord, 'entity' | 'relationships'>): string {
        return compactHash({ entity: record.entity, relationships: record.relationships ?? {} })
    }

    protected rebuildRecordIndexes(): void {
        this.recordHashById.clear()
        this.uniqueRecordIdByTypeAndHash.clear()
        for (const [type, records] of Object.entries(this.collection)) {
            if (!isSupportedGlobalEntityType(type)) continue
            for (const record of records) {
                const hash = this.hashRecord(record)
                this.recordHashById.set(record.recordId, hash)
                const key = `${type}\n${hash}`
                this.uniqueRecordIdByTypeAndHash.set(
                    key,
                    this.uniqueRecordIdByTypeAndHash.has(key) ? null : record.recordId,
                )
            }
        }
    }

    protected rebuildMappingIndex(): void {
        this.mappingByEntityId.clear()
        for (const [type, entries] of Object.entries(this.mapping)) {
            if (!isSupportedGlobalEntityType(type)) continue
            for (const [recordId, entry] of Object.entries(entries)) {
                for (const entityId of entry.entityIds) {
                    this.mappingByEntityId.set(entityId, { type, recordId })
                }
            }
        }
    }

    protected addMapping(
        type: SupportedGlobalEntityType,
        recordId: string,
        entityId: string,
        hash: string,
    ): void {
        const group = this.mapping[type] ??= {}
        const entry: GlobalEntityMappingEntry = group[recordId] ?? {
            entityIds: [],
            lastSyncedHash: hash,
        }
        if (!entry.entityIds.includes(entityId)) entry.entityIds.push(entityId)
        entry.entityIds.sort((left, right) => left.localeCompare(right))
        entry.lastSyncedHash = hash
        group[recordId] = entry
        this.mappingByEntityId.set(entityId, { type, recordId })
    }

    protected unlinkEntityId(target: MappingTarget, entityId: string): void {
        const group = this.mapping[target.type]
        const entry = group?.[target.recordId]
        if (!entry) return
        entry.entityIds = entry.entityIds.filter(id => id !== entityId)
        if (!entry.entityIds.length) delete group[target.recordId]
        this.mappingByEntityId.delete(entityId)
    }

    protected replaceRecord(type: SupportedGlobalEntityType, replacement: GlobalEntityRecord): void {
        const records = this.collection[type] ?? []
        const index = records.findIndex(record => record.recordId === replacement.recordId)
        if (index >= 0) records[index] = replacement
    }

    protected removeRecordFromCollection(recordId: string): void {
        for (const type of Object.keys(this.collection)) {
            const records = this.collection[type]
            const index = records.findIndex(record => record.recordId === recordId)
            if (index < 0) continue
            records.splice(index, 1)
            if (!records.length) delete this.collection[type]
            return
        }
    }

    protected async persistCollection(): Promise<void> {
        this.collection = await this.store.save(this.collection)
        this.rebuildRecordIndexes()
        this.collectionChangedEmitter.fire(this.collection)
    }

    protected runSerialized<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.operationQueue.then(operation, operation)
        this.operationQueue = result.then(() => undefined, () => undefined)
        return result
    }
}
