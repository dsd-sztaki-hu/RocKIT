// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'
import { DataSourceService } from '../src/browser/data-source-service'

interface TestableDataSourceService {
  storageService: {
    getData: jest.Mock
    setData: jest.Mock
  }
  init(): void
}

const createService = (
  stored: string[] = [],
): {
  service: DataSourceService
  storageService: TestableDataSourceService['storageService']
} => {
  const storageService = {
    getData: jest.fn(async () => stored),
    setData: jest.fn(async () => undefined),
  }
  const service = new DataSourceService()
  const testable = service as unknown as TestableDataSourceService
  testable.storageService = storageService
  testable.init()
  return { service, storageService }
}

describe('DataSourceService persistence', () => {
  test('restores provider-neutral source URIs from workspace storage', async () => {
    const stored = [
      'file:///Users/example/Dataset',
      'remote://provider/root/Shared%20Dataset',
    ]
    const { service, storageService } = createService(stored)

    await service.ready

    expect(storageService.getData).toHaveBeenCalledWith('rockit:data-sources')
    expect(service.getAll().map((uri) => uri.toString())).toEqual(stored)
  })

  test('persists additions and removals without duplicating sources', async () => {
    const { service, storageService } = createService()
    const source = new URI('file:///Users/example/Dataset')
    const changes = jest.fn()
    service.onDidChange(changes)

    await service.add(source)
    await service.add(source)
    await service.remove(source)

    expect(storageService.setData).toHaveBeenNthCalledWith(1, 'rockit:data-sources', [
      source.toString(),
    ])
    expect(storageService.setData).toHaveBeenNthCalledWith(2, 'rockit:data-sources', [])
    expect(storageService.setData).toHaveBeenCalledTimes(2)
    expect(changes).toHaveBeenCalledTimes(2)
    expect(service.getAll()).toEqual([])
  })

  test('keeps the existing source list when a replacement cannot be persisted', async () => {
    const oldSource = new URI('gdrive://drive/root-1/Dataset')
    const localSource = new URI('file:///Users/example/Dataset')
    const { service, storageService } = createService([oldSource.toString()])
    await service.ready
    storageService.setData.mockRejectedValueOnce(new Error('storage unavailable'))

    await expect(service.add(localSource)).rejects.toThrow('storage unavailable')
    expect(service.getAll().map((uri) => uri.toString())).toEqual([oldSource.toString()])

    await service.add(localSource)
    storageService.setData.mockRejectedValueOnce(new Error('storage unavailable'))
    await expect(service.remove(oldSource)).rejects.toThrow('storage unavailable')
    expect(service.getAll().map((uri) => uri.toString())).toEqual([
      oldSource.toString(), localSource.toString(),
    ])
  })
})
