// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import 'reflect-metadata'
import { StorageService } from '@theia/core/lib/browser/storage-service'
import { Container } from 'inversify'
import type { AppState } from '../src/browser/state/app-state'
import { AppStateService } from '../src/browser/state/app-state-service'

const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')

beforeAll(() => {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      clearTimeout: () => undefined,
      setTimeout: () => 0,
    },
  })
})

afterAll(() => {
  if (originalWindowDescriptor) {
    Object.defineProperty(globalThis, 'window', originalWindowDescriptor)
  } else {
    delete (globalThis as any).window
  }
})

/**
 * Very small fake StorageService to test persistence wiring.
 */
class InMemoryStorageService implements StorageService {
  private store = new Map<string, any>()

  async getData<T>(key: string): Promise<T | undefined> {
    return this.store.get(key)
  }

  async setData<T>(key: string, data: T): Promise<void> {
    this.store.set(key, data)
  }
}

describe('AppStateService', () => {
  it('keeps structural errors visible when profile validation is updated', () => {
    const service = new AppStateService()
    service.resetValidationForLoadedCrate([{ code: 'missing-context', message: 'Missing @context' }])
    expect(service.validationErrors?.map((error) => error.errorCode)).toEqual(['RO_CRATE_MISSING_CONTEXT'])

    const profileError = {
      path: '$.@graph[./].name', entityId: './', entityType: 'Dataset',
      fieldName: 'name', fieldLabel: 'Name', error: 'Required', error_hu: '', errorCode: 'REQUIRED',
    }
    service.validationErrors = [profileError]
    expect(service.validationErrors?.map((error) => error.errorCode)).toEqual([
      'RO_CRATE_MISSING_CONTEXT', 'REQUIRED',
    ])

    service.validationErrors = []
    expect(service.validationErrors?.map((error) => error.errorCode)).toEqual(['RO_CRATE_MISSING_CONTEXT'])
    service.resetValidationForLoadedCrate([])
    expect(service.validationErrors).toEqual([])
  })

  it('can update and read state', async () => {
    const container = new Container()
    container.bind(StorageService).to(InMemoryStorageService).inSingletonScope()
    container.bind(AppStateService).toSelf().inSingletonScope()

    const service = container.get(AppStateService)
    await (service as any).init() // manually call @postConstruct

    expect(service.dirty).toBe(false)
    service.dirty = true
    expect(service.dirty).toBe(true)
  })

  it('persists state via StorageService', async () => {
    const container = new Container()
    container.bind(StorageService).to(InMemoryStorageService).inSingletonScope()
    container.bind(AppStateService).toSelf().inSingletonScope()

    const service1 = container.get(AppStateService)
    await (service1 as any).init()
    service1.updateState({ theme: 'dark', notifications: ['hello'] })

    const storage = container.get<InMemoryStorageService>(StorageService as any)
    const stored = await storage.getData<AppState>('theia-app-state-extension:app-state')
    expect(stored?.theme).toBe('dark')

    // simulate new instance restoring from storage
    const container2 = new Container()
    container2.bind(StorageService).toConstantValue(storage)
    container2.bind(AppStateService).toSelf().inSingletonScope()

    const service2 = container2.get(AppStateService)
    await (service2 as any).init()
    expect(service2.theme).toBe('dark')
    expect(service2.getState().notifications).toEqual(['hello'])
  })

  it('tracks dirty state against the latest successful save baseline', () => {
    const container = new Container()
    container.bind(StorageService).to(InMemoryStorageService).inSingletonScope()
    container.bind(AppStateService).toSelf().inSingletonScope()
    const service = container.get(AppStateService)
    const original = {
      '@graph': [{ '@id': './', '@type': 'Dataset', name: 'Original' }],
    }
    const edited = {
      '@graph': [{ '@id': './', '@type': 'Dataset', name: 'Edited' }],
    }

    service.roCrate = original
    service.markRoCrateSaved(original)
    expect(JSON.parse(service.getRoCrateSnapshotJson()!)).toEqual(original)
    expect(service.dirty).toBe(false)
    expect(service.isRoCrateDirty(original)).toBe(false)

    service.roCrate = edited
    service.dirty = service.isRoCrateDirty(edited)
    expect(service.dirty).toBe(true)
    expect(JSON.parse(service.getRoCrateSnapshotJson()!)).toEqual(original)

    service.markRoCrateSaved(edited)
    expect(JSON.parse(service.getRoCrateSnapshotJson()!)).toEqual(edited)
    expect(service.dirty).toBe(false)
    expect(service.isRoCrateDirty(edited)).toBe(false)
    expect(service.isRoCrateDirty(original)).toBe(true)
  })

  it('keeps approval changes dirty until the approval sidecar is saved', () => {
    const container = new Container()
    container.bind(StorageService).to(InMemoryStorageService).inSingletonScope()
    container.bind(AppStateService).toSelf().inSingletonScope()
    const service = container.get(AppStateService)
    const crate = {
      '@graph': [{ '@id': './', '@type': 'Dataset', name: 'Dataset' }],
    }
    const pendingApproval = [{
      '@id': './',
      approval: [{
        propertyName: 'name',
        previousValue: 'Original',
        operation: 'update' as const,
        approved: false,
        timestamp: '2026-11-17T00:00:00.000Z',
      }],
    }]

    service.roCrate = crate
    service.roCrateApproval = pendingApproval
    service.setRoCrateSnapshot(crate)
    service.setRoCrateApprovalSnapshot(pendingApproval)
    service.dirty = false

    service.roCrateApproval = []
    expect(service.isRoCrateDirty(crate)).toBe(true)

    service.markRoCrateSaved(crate)
    expect(service.dirty).toBe(true)

    service.markRoCrateApprovalSaved([])
    expect(service.dirty).toBe(false)
    expect(service.isRoCrateDirty(crate)).toBe(false)
  })
})
