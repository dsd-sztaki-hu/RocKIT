import 'reflect-metadata'

jest.mock('rockit-common/lib/browser', () => ({ SecureStorageService: class {} }))

import { DataRepositoryStoreService } from './data-repository-store-service'

describe('DataRepositoryStoreService defaults', () => {
  it.each([undefined, '[]'])('creates defaults for an empty registry (%s) and preserves user edits', async initialContent => {
    const folder = {}
    const uri = { parent: folder }
    let content: string | undefined = initialContent
    const fileService = {
      exists: jest.fn(async target => target === folder || content !== undefined),
      createFolder: jest.fn(),
      read: jest.fn(async () => ({ value: content })),
      write: jest.fn(async (_target, value) => { content = value }),
    }
    const secureStorage = {
      findCredentials: jest.fn().mockResolvedValue([]),
      deletePassword: jest.fn(),
      setPassword: jest.fn(),
    }
    const store = new DataRepositoryStoreService(fileService as any, {} as any, secureStorage as any) as any
    store.getConfigUri = jest.fn().mockResolvedValue(uri)
    store.getEnvConfig = jest.fn().mockResolvedValue({ keytarService: 'RocKIT.DataRepository' })

    const initial = await store.loadRepositories()
    expect(initial).toEqual([
      { id: 'preconfigured-arp', title: 'ARP', baseUrl: 'https://repo.researchdata.hu/', providerId: 'arp', apiKey: undefined },
      { id: 'preconfigured-harvard-dataverse', title: 'Harvard Dataverse', baseUrl: 'https://dataverse.harvard.edu/', providerId: 'dataverse', apiKey: undefined },
      { id: 'preconfigured-zenodo', title: 'Zenodo', baseUrl: 'https://zenodo.org/', providerId: 'zenodo', apiKey: undefined },
    ])
    expect(fileService.write).toHaveBeenCalledTimes(1)

    await store.saveRepositories([{ ...initial[0], title: 'My ARP', apiKey: 'private' }])
    expect(await store.loadRepositories()).toEqual([
      { ...initial[0], title: 'My ARP', apiKey: undefined },
    ])
    expect(fileService.write).toHaveBeenCalledTimes(2)
  })

  it('does not add defaults to an existing registry', async () => {
    const existing = [{ id: 'custom', title: 'Custom', baseUrl: 'https://example.org', providerId: 'dataverse' }]
    const fileService = {
      exists: jest.fn().mockResolvedValue(true),
      read: jest.fn().mockResolvedValue({ value: JSON.stringify(existing) }),
      write: jest.fn(),
    }
    const secureStorage = { findCredentials: jest.fn().mockResolvedValue([]), deletePassword: jest.fn() }
    const store = new DataRepositoryStoreService(fileService as any, {} as any, secureStorage as any) as any
    store.getConfigUri = jest.fn().mockResolvedValue({ parent: {} })
    store.getEnvConfig = jest.fn().mockResolvedValue({ keytarService: 'RocKIT.DataRepository' })

    expect(await store.loadRepositories()).toEqual([{ ...existing[0], apiKey: undefined }])
    expect(fileService.write).not.toHaveBeenCalled()
  })
})
