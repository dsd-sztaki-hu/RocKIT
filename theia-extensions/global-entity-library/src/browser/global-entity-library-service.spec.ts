// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

jest.mock('@theia/workspace/lib/browser', () => ({ WorkspaceService: class WorkspaceService {} }))
jest.mock('@theia/core/lib/browser/dialogs', () => ({ ConfirmDialog: class ConfirmDialog {} }))
jest.mock('@theia/filesystem/lib/browser/file-service', () => ({ FileService: class FileService {} }))
jest.mock('./global-entity-import-settings', () => ({
    GlobalEntityImportSettings: class GlobalEntityImportSettings {},
}))
jest.mock('app-state/lib/browser/state/app-state-service', () => ({
    AppStateService: class AppStateService {},
}))
jest.mock('./global-entity-library-store', () => ({
    GlobalEntityLibraryStore: class GlobalEntityLibraryStore {},
    getPrimaryEntityType: (entity: Record<string, unknown>) => {
        const type = Array.isArray(entity['@type']) ? entity['@type'][0] : entity['@type']
        return typeof type === 'string' ? type : 'Thing'
    },
    isSupportedGlobalEntityType: (type: string) =>
        !['file', 'dataset', 'description', 'dsdescription'].includes(type.split(/[\/#]/).pop()?.toLowerCase() ?? ''),
    sanitizeGlobalEntity: (entity: Record<string, unknown>) => {
        const { '@id': _id, '@reverse': _reverse, recordId: _recordId, relationships: _relationships, ...safe } = entity
        return safe
    },
    withDefaultDisplayName: (entity: Record<string, unknown>, type: string) => {
        const { '@id': _id, '@reverse': _reverse, recordId: _recordId, relationships: _relationships, ...safe } = entity
        const roleName = type === 'author'
            ? safe.authorName
            : type === 'datasetContact'
                ? safe.datasetContactName
                : safe.name
        return safe.name || !roleName ? safe : { ...safe, name: roleName }
    },
}))
jest.mock('./global-entity-mapping-store', () => ({
    GlobalEntityMappingStore: class GlobalEntityMappingStore {},
}))

import { GlobalEntityLibraryService } from './global-entity-library-service'
import { URI } from '@theia/core/lib/common/uri'

type TestService = Pick<GlobalEntityLibraryService, 'getCollection' | 'saveRecord'> & {
    store: { load: jest.Mock; save: jest.Mock }
    mappingStore: { load: jest.Mock; save: jest.Mock }
    importSettings: { load: jest.Mock; save: jest.Mock }
    workspaceService: { tryGetRoots: jest.Mock }
    fileService: { readFile: jest.Mock }
    appStateService: { roCrate?: Record<string, unknown>; roCrateMetadataUri?: string }
    scheduleReconcile: jest.Mock
}

const workspace = new URI('file:///workspace')
const metadataUri = workspace.resolve('ro-crate-metadata.json').toString()

const savedCrate = (graph: Record<string, unknown>[], etag = 'saved-1') => ({
    value: { toString: () => JSON.stringify({ '@graph': graph }) },
    etag,
})

const createService = (collection: Record<string, unknown[]> = {}): TestService => {
    const service = new GlobalEntityLibraryService() as unknown as TestService
    service.store = {
        load: jest.fn().mockResolvedValue(collection),
        save: jest.fn().mockImplementation(async (value: unknown) => value),
    }
    service.mappingStore = {
        load: jest.fn().mockResolvedValue({}),
        save: jest.fn().mockResolvedValue(undefined),
    }
    service.importSettings = { load: jest.fn(), save: jest.fn() }
    service.workspaceService = { tryGetRoots: jest.fn().mockReturnValue([{ resource: workspace }]) }
    service.fileService = { readFile: jest.fn().mockResolvedValue(savedCrate([])) }
    service.appStateService = {}
    service.scheduleReconcile = jest.fn()
    return service
}

describe('GlobalEntityLibraryService', () => {
    it('retries loading after corrupt library JSON is corrected without overwriting the file', async () => {
        const service = createService()
        service.store.load.mockRejectedValueOnce(new SyntaxError('Invalid JSON'))

        await expect(service.getCollection()).rejects.toThrow('Invalid JSON')
        expect(service.store.save).not.toHaveBeenCalled()

        await expect(service.getCollection()).resolves.toEqual({})
        expect(service.store.load).toHaveBeenCalledTimes(2)
        expect(service.store.save).not.toHaveBeenCalled()
    })

    it('replaces a duplicate record identifier and removes transient entity fields', async () => {
        const service = createService({
            author: [{ recordId: 'record-1', entity: { '@type': ['author'], name: 'Old' } }],
        })

        await service.saveRecord({
            recordId: 'record-1',
            entity: {
                '@id': '#temporary',
                '@type': 'datasetContact',
                '@reverse': { contact: [] },
                name: 'New',
            },
        })

        expect(service.store.save).toHaveBeenCalledWith({
            datasetContact: [{
                recordId: 'record-1',
                entity: { '@type': ['datasetContact'], name: 'New' },
                relationships: {},
            }],
        })
    })

    it('recovers its operation queue after a collection write failure', async () => {
        const service = createService()
        service.store.save.mockRejectedValueOnce(new Error('disk unavailable'))
        const record = { recordId: 'record-1', entity: { '@type': 'author', name: 'Ada' } }

        await expect(service.saveRecord(record)).rejects.toThrow('disk unavailable')
        await expect(service.saveRecord(record)).resolves.toEqual({
            author: [{
                recordId: 'record-1',
                entity: { '@type': ['author'], name: 'Ada' },
                relationships: {},
            }],
        })
    })

    it('adds a display name when a saved record only has its metadata name', async () => {
        const service = createService()

        await service.saveRecord({
            recordId: 'record-1',
            entity: { '@type': 'author', authorName: 'Ada Lovelace' },
        })

        expect(service.store.save).toHaveBeenCalledWith({
            author: [{
                recordId: 'record-1',
                entity: { '@type': ['author'], authorName: 'Ada Lovelace', name: 'Ada Lovelace' },
                relationships: {},
            }],
        })
    })

    it('reconciles a crate entity with one matching global record instead of duplicating it', async () => {
        const service = createService({
            author: [{
                recordId: 'ada',
                entity: { '@type': ['author'], name: 'Ada' },
                relationships: {},
            }],
        })
        service.importSettings.load.mockResolvedValue(true)
        service.appStateService.roCrateMetadataUri = metadataUri
        service.appStateService.roCrate = {
            '@graph': [{ '@id': '#person', '@type': 'author', name: 'Ada' }],
        }
        service.fileService.readFile.mockResolvedValue(savedCrate([
            { '@id': '#person', '@type': 'author', name: 'Ada' },
        ]))

        const collection = await service.getCollection()

        expect(collection.author).toHaveLength(1)
        expect(service.store.save).not.toHaveBeenCalled()
        expect(service.mappingStore.save).toHaveBeenCalledWith(workspace, {
            author: {
                ada: expect.objectContaining({ entityIds: ['#person'] }),
            },
        })
    })

    it('imports reusable Schema.org entities while excluding files, datasets, and descriptions', async () => {
        const service = createService()
        const graph = [
            { '@id': 'ro-crate-metadata.json', '@type': 'CreativeWork', name: 'RO-Crate Metadata' },
            { '@id': '#person', '@type': 'Person', name: 'Teszt Elek' },
            { '@id': '#organization', '@type': 'Organization', name: 'SZTAKI' },
            { '@id': 'data.csv', '@type': 'File', name: 'Data' },
            { '@id': './', '@type': ['Dataset', 'CreativeWork'], name: 'Dataset' },
            { '@id': '#description', '@type': 'dsDescription', name: 'Description' },
        ]
        service.importSettings.load.mockResolvedValue(true)
        service.appStateService.roCrateMetadataUri = metadataUri
        service.appStateService.roCrate = { '@graph': graph }
        service.fileService.readFile.mockResolvedValue(savedCrate(graph))

        const collection = await service.getCollection()

        expect(collection.Person).toHaveLength(1)
        expect(collection.Organization).toHaveLength(1)
        expect(collection.File).toBeUndefined()
        expect(collection.Dataset).toBeUndefined()
        expect(collection.dsDescription).toBeUndefined()
        expect(collection.CreativeWork).toBeUndefined()
    })

    it.each([undefined, false])('does not import or update crate records when consent is %s', async (enabled) => {
        const service = createService()
        service.importSettings.load.mockResolvedValue(enabled)
        service.appStateService.roCrateMetadataUri = metadataUri
        service.appStateService.roCrate = {
            '@graph': [{ '@id': '#contact', '@type': 'datasetContact', email: 'contact@example.test' }],
        }
        service.fileService.readFile.mockResolvedValue(savedCrate([
            { '@id': '#contact', '@type': 'datasetContact', email: 'contact@example.test' },
        ]))

        await expect(service.getCollection()).resolves.toEqual({})
        expect(service.store.save).not.toHaveBeenCalled()
        expect(service.mappingStore.save).not.toHaveBeenCalled()
    })

    it('only synchronizes saved authors even when the open crate has edits or has undone them', async () => {
        const service = createService()
        const author = { '@id': '#author', '@type': 'author', name: 'Saved Author' }
        service.importSettings.load.mockResolvedValue(true)
        service.appStateService.roCrateMetadataUri = metadataUri
        service.appStateService.roCrate = {
            '@graph': [
                { ...author, name: 'Unsaved Rename' },
                { '@id': '#draft-contact', '@type': 'datasetContact', name: 'Unsaved Contact' },
            ],
        }
        service.fileService.readFile.mockResolvedValue(savedCrate([author]))

        const collection = await service.getCollection()
        expect(collection.author[0].entity.name).toBe('Saved Author')
        expect(collection.datasetContact).toBeUndefined()
        expect(service.mappingStore.save.mock.lastCall[1].datasetContact).toBeUndefined()
        service.appStateService.roCrate = { '@graph': [author] }
        await service.getCollection()
        expect(service.store.save).toHaveBeenCalledTimes(1)
        expect(service.mappingStore.save).toHaveBeenCalledTimes(1)

        service.fileService.readFile.mockResolvedValue(savedCrate([{ ...author, name: 'Saved Rename' }], 'saved-2'))
        const updated = await service.getCollection()
        expect(updated.author[0].entity.name).toBe('Saved Rename')
        expect(service.store.save).toHaveBeenCalledTimes(2)
    })

    it('never uses the new workspace consent for the previous workspace crate', async () => {
        const service = createService()
        service.importSettings.load.mockImplementation(async () => {
            service.workspaceService.tryGetRoots.mockReturnValue([{ resource: new URI('file:///other') }])
            return true
        })
        service.appStateService.roCrateMetadataUri = metadataUri
        service.appStateService.roCrate = {
            '@graph': [{ '@id': '#author', '@type': 'author', name: 'Ada' }],
        }

        await expect(service.getCollection()).resolves.toEqual({})
        expect(service.store.save).not.toHaveBeenCalled()
        expect(service.mappingStore.save).not.toHaveBeenCalled()
    })
})
