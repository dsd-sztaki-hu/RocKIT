// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

jest.mock('@theia/filesystem/lib/browser/file-service', () => ({ FileService: class FileService {} }))
jest.mock('rockit-common/lib/browser', () => ({
    readUtf8TextFile: jest.fn(),
    writeUtf8TextFile: jest.fn(),
}))

import { GlobalEntityLibraryStore } from './global-entity-library-store'

describe('GlobalEntityLibraryStore collection normalization', () => {
    const normalize = (value: unknown) =>
        (GlobalEntityLibraryStore.prototype as any).normalizeCollection(value)

    it('keeps supported records, removes transient fields, and normalizes their type', () => {
        expect(normalize({
            File: [{ recordId: 'file', entity: { name: 'Ignored file' } }],
            Dataset: [{ recordId: 'dataset', entity: { name: 'Ignored dataset' } }],
            dsDescription: [{ recordId: 'description', entity: { name: 'Ignored description' } }],
            author: [
                {
                    recordId: 'ada',
                    entity: {
                        '@id': '#ada',
                        '@type': 'Thing',
                        '@reverse': { creator: [] },
                        name: 'Ada',
                    },
                    relationships: {
                        affiliation: ['org-1', 2],
                        empty: [],
                    },
                },
                { recordId: '', entity: { name: 'Invalid' } },
            ],
        })).toEqual({
            author: [{
                recordId: 'ada',
                entity: { '@type': ['author'], name: 'Ada' },
                relationships: { affiliation: ['org-1'] },
            }],
        })
    })

    it('keeps arbitrary reusable entity types', () => {
        expect(normalize({
            Person: [{ recordId: 'person', entity: { name: 'Teszt Elek', email: 'test@example.org' } }],
            Organization: [{ recordId: 'org', entity: { name: 'SZTAKI' } }],
            BoundingBox: [{ recordId: 'bounds', entity: { name: 'Study area' } }],
        })).toEqual({
            BoundingBox: [{
                recordId: 'bounds',
                entity: { '@type': ['BoundingBox'], name: 'Study area' },
                relationships: undefined,
            }],
            Organization: [{
                recordId: 'org',
                entity: { '@type': ['Organization'], name: 'SZTAKI' },
                relationships: undefined,
            }],
            Person: [{
                recordId: 'person',
                entity: { '@type': ['Person'], name: 'Teszt Elek', email: 'test@example.org' },
                relationships: undefined,
            }],
        })
    })

    it('rejects a collection that is not an object', () => {
        expect(() => normalize([])).toThrow('must be a JSON object grouped by entity type')
        expect(() => normalize(null)).toThrow('must be a JSON object grouped by entity type')
    })

    it('defaults a missing display name from the role-specific name', () => {
        expect(normalize({
            author: [{
                recordId: 'ada',
                entity: { '@type': 'author', authorName: 'Ada Lovelace' },
            }],
            datasetContact: [{
                recordId: 'contact',
                entity: { datasetContactName: 'Support' },
            }],
        })).toEqual({
            author: [{
                recordId: 'ada',
                entity: { '@type': ['author'], authorName: 'Ada Lovelace', name: 'Ada Lovelace' },
                relationships: undefined,
            }],
            datasetContact: [{
                recordId: 'contact',
                entity: { '@type': ['datasetContact'], datasetContactName: 'Support', name: 'Support' },
                relationships: undefined,
            }],
        })
    })
})
