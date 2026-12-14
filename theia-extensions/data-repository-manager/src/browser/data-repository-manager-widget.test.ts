// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import 'reflect-metadata'

const mockConfigDialogOpen = jest.fn()
const mockConfigDialogConstructor = jest.fn()
const mockDeleteDialogOpen = jest.fn()
const mockLinkDialogOpen = jest.fn()
const mockSelectorOpen = jest.fn()
const mockSelectorConstructor = jest.fn()

jest.mock('./components/arp-ro-crate-import-dialog', () => ({
  ArpRoCrateImportDialog: class {
    open = () => mockLinkDialogOpen()
  },
}))

jest.mock('./components/data-repository-selector-dialog', () => ({
  DataRepositorySelectorDialog: class {
    constructor(...args: unknown[]) { mockSelectorConstructor(...args) }
    open = () => mockSelectorOpen()
  },
}))

jest.mock('./components/data-repository-config-dialog', () => ({
  DataRepositoryConfigDialog: class DataRepositoryConfigDialog {
    constructor(...args: unknown[]) {
      mockConfigDialogConstructor(...args)
    }

    open() {
      return mockConfigDialogOpen()
    }
  },
}))

jest.mock('./components/data-repository-delete-dialog', () => ({
  DataRepositoryDeleteDialog: class DataRepositoryDeleteDialog {
    open() {
      return mockDeleteDialogOpen()
    }
  },
}))

jest.mock('rockit-common/lib/browser', () => ({
  buildDocumentationUrl: jest.fn((version: string, page: string) =>
    `https://docs.example/${version}/${page}`),
  ROCKIT_DOCUMENTATION_PAGES: {
    REPOSITORY_EXPORT_IMPORT: 'repository-export-import',
  },
}))

jest.mock('@theia/workspace/lib/browser', () => ({
  WorkspaceService: class WorkspaceService {},
}))

jest.mock('app-state/lib/browser/state/app-state-service', () => ({
  AppStateService: class AppStateService {},
}))

jest.mock('app-state/lib/browser/state/ro-crate-loader', () => ({
  RoCrateLoaderContribution: class RoCrateLoaderContribution {},
}))

jest.mock('rockit-loadmask/lib/browser/loadmask-service', () => ({
  LoadMaskService: class LoadMaskService {},
}))

jest.mock('./repository-provider-service', () => ({
  RepositoryProviderService: class RepositoryProviderService {},
}))

jest.mock('crosswalk-manager/lib/browser/crosswalk-registry', () => ({
  CrosswalkRegistry: class CrosswalkRegistry {},
}))

jest.mock('./services/arp-ro-crate-export-service', () => ({
  ArpRoCrateExportService: class ArpRoCrateExportService {},
}))

jest.mock('./services/arp-ro-crate-import-service', () => ({
  ArpRoCrateImportService: class ArpRoCrateImportService {},
}))

jest.mock('./services/arp-ro-crate-link-service', () => ({
  ArpRoCrateLinkService: class ArpRoCrateLinkService {},
}))

jest.mock('./services/data-repository-export-delete-service', () => ({
  DataRepositoryExportDeleteService: class DataRepositoryExportDeleteService {},
}))

jest.mock('./services/data-repository-store-service', () => ({
  DataRepositoryStoreService: class DataRepositoryStoreService {},
}))

jest.mock('./services/native-dataverse-export-service', () => ({
  NativeDataverseExportService: class NativeDataverseExportService {},
}))

jest.mock('./services/native-dataverse-import-service', () => ({
  NativeDataverseImportService: class NativeDataverseImportService {},
}))

import { DataRepositoryManagerWidget } from './data-repository-manager-widget'
import { RepositoryRequiredMetadataDialog } from './components/repository-required-metadata-dialog'
import type { DataRepositoryConfig } from './types'

const repository: DataRepositoryConfig = {
  id: 'repository-1',
  title: 'Demo Dataverse',
  baseUrl: 'https://demo.dataverse.org',
  apiKey: 'secret',
  providerId: 'dataverse',
}

const createWidget = () => {
  const storeService = {
    onDidChange: jest.fn(() => ({ dispose: jest.fn() })),
    loadRepositories: jest.fn().mockResolvedValue([repository]),
    saveRepository: jest.fn().mockResolvedValue(undefined),
    deleteRepositories: jest.fn().mockResolvedValue(undefined),
  }
  const providers = [{
    id: 'dataverse',
    displayName: 'Dataverse',
    extensionId: 'SZTAKI-DSD.dataverse-repository-provider',
    protocolVersion: '1.0',
    operations: { validate: 'rockit.dataverse.validate' },
  }]
  const providerService = {
    listProviders: jest.fn(() => providers),
    getProviderForRepository: jest.fn(),
    executeForRepository: jest.fn(),
    supports: jest.fn(() => true),
    beginOperationProgress: jest.fn(() => ({ cancel: jest.fn() })),
    withOperationProgress: jest.fn(async (
      _repository: DataRepositoryConfig,
      _operation: string,
      task: () => Promise<unknown>,
    ) => task()),
    updateOperationProgress: jest.fn(),
    withUserInput: jest.fn(async (task: () => Promise<unknown>) => task()),
  }
  const crosswalks = [{
    id: 'arp-dataverse',
    name: 'ARP - Dataverse',
    importedAt: '2026-10-26T00:00:00.000Z',
    ruleCount: 1,
  }]
  const crosswalkRegistryService = {
    list: jest.fn().mockResolvedValue(crosswalks),
  }
  const workspaceService = { tryGetRoots: jest.fn(() => []) }
  const messageService = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  const appStateService = { roCrateStructuralErrors: [] }

  const widget = new DataRepositoryManagerWidget(
    messageService as any,
    storeService as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    appStateService as any,
    {} as any,
    {} as any,
    {} as any,
    workspaceService as any,
    providerService as any,
    crosswalkRegistryService as any,
  ) as any
  widget.update = jest.fn()
  widget.appStateService = { roCrateStructuralErrors: [] }

  return {
    widget,
    storeService,
    providerService,
    crosswalkRegistryService,
    providers,
    crosswalks,
    messageService,
  }
}

describe('DataRepositoryManagerWidget', () => {
  beforeEach(() => {
    mockConfigDialogOpen.mockReset()
    mockConfigDialogConstructor.mockClear()
    mockDeleteDialogOpen.mockReset()
    mockLinkDialogOpen.mockReset()
    mockSelectorOpen.mockReset()
    mockSelectorConstructor.mockClear()
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('selects and forwards the ROHub crosswalk for a new export', async () => {
    const { widget } = createWidget()
    const rohub = { ...repository, providerId: 'rohub' }
    widget.hasUnsavedRoCrateChanges = jest.fn(() => false)
    widget.selectUploadOptionsForCreate = jest.fn().mockResolvedValue({
      crosswalkId: 'arp-rohub', providerOptions: {
        accessMode: 'PRIVATE', researchAreas: ['Engineering'],
      },
    })
    widget.executePluginRepositoryOperation = jest.fn().mockResolvedValue(undefined)
    await widget.handleExportToRemote({ repository: rohub, action: 'export' })
    expect(widget.selectUploadOptionsForCreate).toHaveBeenCalledWith(rohub)
    expect(widget.executePluginRepositoryOperation).toHaveBeenCalledWith(rohub, 'create', {
      repository: rohub, exportTarget: undefined, syncMode: undefined, crosswalkId: 'arp-rohub',
      accessMode: 'PRIVATE', researchAreas: ['Engineering'],
    })
  })

  it('places ROHub visibility below the crosswalk in the upload options', async () => {
    const { widget, providerService } = createWidget()
    providerService.supports.mockReturnValue(true)
    providerService.executeForRepository.mockResolvedValue({ fields: [
      { id: 'accessMode', label: 'Visibility', type: 'select', required: true, defaultValue: 'PUBLIC',
        options: [{ value: 'PUBLIC', label: 'Public' }, { value: 'OPEN', label: 'Open' }] },
      { id: 'researchAreas', label: 'Research areas', type: 'multiselect', required: true,
        options: [{ value: 'Engineering', label: 'Engineering' }] },
    ] })
    const open = jest.spyOn(RepositoryRequiredMetadataDialog.prototype, 'open').mockResolvedValue({
      crosswalkId: 'arp-dataverse', accessMode: 'OPEN', researchAreas: ['Engineering'],
    })

    await expect(widget.selectUploadOptionsForCreate({ ...repository, providerId: 'rohub' })).resolves.toEqual({
      crosswalkId: 'arp-dataverse', providerOptions: {
        accessMode: 'OPEN', researchAreas: ['Engineering'],
      },
    })
    const prompt = (open.mock.instances[0] as unknown as { prompt: { fields: Array<{ id: string }> } }).prompt
    expect(prompt.fields.map(field => field.id)).toEqual(['crosswalkId', 'accessMode', 'researchAreas'])
    expect(providerService.executeForRepository).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'rohub' }), 'createOptions', expect.any(Object),
    )
  })

  it('prefills only a resource type offered by the connected InvenioRDM repository', async () => {
    const { widget, providerService, crosswalkRegistryService } = createWidget()
    widget.appStateService = { roCrate: { '@graph': [
      { '@id': './', '@type': 'Dataset', name: 'Crate title' },
    ] } }
    crosswalkRegistryService.list.mockResolvedValue([])
    providerService.executeForRepository.mockResolvedValue({ fields: [{
      id: 'resourceTypeId', label: 'Resource type', type: 'select', required: true,
      options: [{ value: 'dataset', label: 'Dataset (dataset)' }],
    }] })
    const open = jest.spyOn(RepositoryRequiredMetadataDialog.prototype, 'open').mockResolvedValue({
      crosswalkId: '__rockit_no_crosswalk__', resourceTypeId: 'dataset',
    })
    await widget.selectUploadOptionsForCreate({ ...repository, providerId: 'invenio' })
    const prompt = (open.mock.instances[0] as unknown as { prompt: { fields: Array<{ id: string; defaultValue?: string }> } }).prompt
    expect(prompt.fields.find(field => field.id === 'resourceTypeId')?.defaultValue).toBe('dataset')

    providerService.executeForRepository.mockResolvedValue({ fields: [{
      id: 'resourceTypeId', label: 'Resource type', type: 'select', required: true,
      options: [{ value: 'software', label: 'Software (software)' }],
    }] })
    await widget.selectUploadOptionsForCreate({ ...repository, providerId: 'invenio' })
    const secondPrompt = (open.mock.instances[1] as unknown as { prompt: { fields: Array<{ id: string; defaultValue?: string }> } }).prompt
    expect(secondPrompt.fields.find(field => field.id === 'resourceTypeId')?.defaultValue).toBe('')
  })

  it('keeps separate RoHub import records when merging export history without mapping files', () => {
    const { widget } = createWidget()
    const targets = ['a', 'b'].map(id => ({ recordId: `rohub-import:${id}`, mappingFile: '' }))
    expect(widget.mergeExportTargets({ repo: targets }).repo).toHaveLength(2)
  })

  it('links a dataset URL automatically when exactly one repository matches', async () => {
    const { widget, messageService } = createWidget()
    const datasetUrl = 'https://demo.dataverse.org/dataset.xhtml?persistentId=hdl:21.15109/ARP/EXAMPLE'
    mockLinkDialogOpen.mockResolvedValue({ datasetUrl })
    widget.arpLinkService = {
      previewDataverseLinkWithProvider: jest.fn().mockResolvedValue({ titleMismatch: false }),
      linkDataverseWithProvider: jest.fn().mockResolvedValue({
        target: 'https://hdl.handle.net/21.15109/ARP/EXAMPLE',
        mappedEntityCount: 1,
        mappingFileName: 'mapping.json',
        unmappedEntityIds: [],
      }),
    }
    widget.selectCrosswalkForUpload = jest.fn().mockResolvedValue(null)
    widget.showTargetNotification = jest.fn()

    await widget.handleLinkLocalToRemote()

    expect(mockSelectorOpen).not.toHaveBeenCalled()
    expect(widget.arpLinkService.previewDataverseLinkWithProvider)
      .toHaveBeenCalledWith(repository, datasetUrl, expect.any(Function))
    expect(widget.arpLinkService.linkDataverseWithProvider)
      .toHaveBeenCalledWith(repository, datasetUrl, expect.any(Function), undefined)
    expect(widget.showTargetNotification).toHaveBeenCalled()
    expect(messageService.error).not.toHaveBeenCalled()
  })

  it('offers only accounts for the URL host and uses the chosen account', async () => {
    const { widget, storeService } = createWidget()
    const admin = { ...repository, id: 'admin', title: 'Admin', apiKey: 'admin-key' }
    const unrelated = { ...repository, id: 'other', baseUrl: 'https://other.example.org' }
    storeService.loadRepositories.mockResolvedValue([repository, admin, unrelated])
    const datasetUrl = 'https://demo.dataverse.org/dataset.xhtml?persistentId=hdl:example'
    mockLinkDialogOpen.mockResolvedValue({ datasetUrl })
    mockSelectorOpen.mockResolvedValue({ repository: admin, action: 'link' })
    widget.arpLinkService = {
      previewDataverseLinkWithProvider: jest.fn().mockResolvedValue({ titleMismatch: false }),
    }
    widget.selectCrosswalkForUpload = jest.fn().mockResolvedValue(undefined)

    await widget.handleLinkLocalToRemote()

    expect(mockSelectorConstructor.mock.calls[0][0]).toEqual([repository, admin])
    const repositoryFilter = mockSelectorConstructor.mock.calls[0].at(-1)
    expect(repositoryFilter(repository)).toBe(true)
    expect(repositoryFilter(unrelated)).toBe(false)
    expect(widget.arpLinkService.previewDataverseLinkWithProvider)
      .toHaveBeenCalledWith(admin, datasetUrl, expect.any(Function))
  })

  it.each([
    'hdl:21.15109/ARP/EXAMPLE',
    'https://demo.dataverse.org.attacker.example/record/1',
    'https://other.example.org/record/1?repository=demo.dataverse.org',
    'https://demo.dataverse.org@other.example.org/record/1',
  ])('reports an unmatched dataset URL without choosing an unrelated repository: %s', async datasetUrl => {
    const { widget, messageService, providerService } = createWidget()
    mockLinkDialogOpen.mockResolvedValue({ datasetUrl })
    jest.spyOn(console, 'error').mockImplementation(() => undefined)

    await widget.handleLinkLocalToRemote()

    expect(mockSelectorOpen).not.toHaveBeenCalled()
    expect(providerService.executeForRepository).not.toHaveBeenCalled()
    expect(messageService.error).toHaveBeenCalledWith(
      expect.stringContaining('No registered repository matches this dataset URL.'),
      expect.any(Object),
    )
  })

  it('reports an unavailable link provider for an inferred repository URL', async () => {
    const { widget, providerService, messageService } = createWidget()
    mockLinkDialogOpen.mockResolvedValue({
      datasetUrl: 'https://demo.dataverse.org/dataset.xhtml?persistentId=hdl:example',
    })
    providerService.supports.mockReturnValue(false)
    jest.spyOn(console, 'error').mockImplementation(() => undefined)

    await widget.handleLinkLocalToRemote()

    expect(mockSelectorOpen).not.toHaveBeenCalled()
    expect(messageService.error).toHaveBeenCalledWith(
      expect.stringContaining('does not have an available provider that supports linking'),
      expect.any(Object),
    )
  })

  it('reports repository selection failures instead of silently abandoning the link', async () => {
    const { widget, messageService, storeService } = createWidget()
    storeService.loadRepositories.mockResolvedValue([
      repository, { ...repository, id: 'admin', apiKey: 'admin-key' },
    ])
    mockLinkDialogOpen.mockResolvedValue({ datasetUrl: 'https://demo.dataverse.org/record/1' })
    mockSelectorOpen.mockRejectedValue(new Error('Repository selection failed'))
    jest.spyOn(console, 'error').mockImplementation(() => undefined)

    await widget.handleLinkLocalToRemote()

    expect(messageService.error).toHaveBeenCalledWith(
      'Dataset link failed: Repository selection failed',
      expect.any(Object),
    )
  })

  it('loads repository connections and clears stale table selection', async () => {
    const { widget, storeService } = createWidget()
    widget.selectedKeys = ['stale-selection']

    await widget.loadData()

    expect(storeService.loadRepositories).toHaveBeenCalledTimes(1)
    expect(widget.repositories).toEqual([repository])
    expect(widget.selectedKeys).toEqual([])
    expect(widget.isLoading).toBe(false)
    expect(widget.update).toHaveBeenCalledTimes(2)
  })

  it('leaves the widget usable when loading stored repositories fails', async () => {
    const { widget, storeService } = createWidget()
    const error = new Error('storage unavailable')
    storeService.loadRepositories.mockRejectedValueOnce(error)
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined)

    try {
      await widget.loadData()
    } finally {
      errorSpy.mockRestore()
    }

    expect(widget.isLoading).toBe(false)
    expect(widget.repositories).toEqual([])
    expect(widget.update).toHaveBeenCalledTimes(2)
  })

  it('opens repository creation with only registered plugin providers', async () => {
    const {
      widget,
      storeService,
      providerService,
      providers,
      messageService,
    } = createWidget()
    mockConfigDialogOpen.mockResolvedValue(repository)

    await widget.handleAddRepository()

    expect(providerService.listProviders).toHaveBeenCalledTimes(1)
    expect(mockConfigDialogConstructor).toHaveBeenCalledWith(
      undefined,
      providers,
      providerService,
      messageService,
    )
    expect(storeService.saveRepository).toHaveBeenCalledWith(repository)
  })

  it('does not save a repository when the plugin-backed dialog is cancelled', async () => {
    const { widget, storeService } = createWidget()
    mockConfigDialogOpen.mockResolvedValue(undefined)

    await widget.handleAddRepository()

    expect(storeService.saveRepository).not.toHaveBeenCalled()
  })

  it('deletes selected repositories only after confirmation', async () => {
    const { widget, storeService } = createWidget()
    widget.selectedKeys = ['repository-1', 42]
    mockDeleteDialogOpen.mockResolvedValueOnce(false).mockResolvedValueOnce(true)

    await widget.handleDeleteSelected()
    expect(storeService.deleteRepositories).not.toHaveBeenCalled()
    expect(widget.selectedKeys).toEqual(['repository-1', 42])

    await widget.handleDeleteSelected()
    expect(storeService.deleteRepositories).toHaveBeenCalledWith(['repository-1', '42'])
    expect(widget.selectedKeys).toEqual([])
  })

  it.each([
    ['https://zenodo.org/uploads/123', 'https://zenodo.org/uploads/123'],
    ['hdl:21.11116/0000-000A-1234', 'https://hdl.handle.net/21.11116/0000-000A-1234'],
    ['21.11116/0000-000A-1234', 'https://hdl.handle.net/21.11116/0000-000A-1234'],
    ['doi:10.1234/example', undefined],
    ['', undefined],
  ])('normalizes an export target safely: %s', (target, expected) => {
    const { widget } = createWidget()

    expect(widget.externalTargetUrl(target)).toBe(expected)
  })

  it('releases repository progress while sync refresh requests user input', async () => {
    const { widget, providerService } = createWidget()
    const events: string[] = []
    providerService.withOperationProgress = jest.fn(async (
      _repository: DataRepositoryConfig,
      _operation: string,
      task: () => Promise<unknown>,
    ) => {
      events.push('progress started')
      try {
        return await task()
      } finally {
        events.push('progress stopped')
      }
    })
    providerService.updateOperationProgress = jest.fn()
    providerService.withUserInput = jest.fn(async (task: () => Promise<unknown>) => {
      events.push('progress suspended')
      try {
        return await task()
      } finally {
        events.push('progress resumed')
      }
    })
    widget.waitForLoadMaskPaint = jest.fn().mockResolvedValue(undefined)
    widget.roCrateLoader = {
      refresh: jest.fn(async () => {
        events.push('refresh')
      }),
    }
    widget.loadData = jest.fn(async () => {
      events.push('repository data reloaded')
    })

    await widget.runRepositoryOperation(repository, 'sync', async () => {
      events.push('sync')
      return { cancelled: false }
    })

    expect(events).toEqual([
      'progress started',
      'sync',
      'progress suspended',
      'refresh',
      'progress resumed',
      'repository data reloaded',
      'progress stopped',
    ])
  })

  it.each(['create', 'update'] as const)(
    'offers the Zenodo deposition link after a successful %s',
    async (operation) => {
      const { widget, providerService, messageService } = createWidget()
      const zenodo = {
        ...repository,
        providerId: 'zenodo',
        title: 'Zenodo',
      }
      providerService.getProviderForRepository = jest.fn(() => ({
        id: 'zenodo',
        displayName: 'Zenodo',
      }))
      providerService.executeForRepository = jest.fn().mockResolvedValue({
        landingPage: 'https://zenodo.org/uploads/123',
      })
      widget.runRepositoryOperation = jest.fn(async (
        _repository: DataRepositoryConfig,
        _operation: string,
        task: () => Promise<unknown>,
      ) => task())
      widget.showTargetNotification = jest.fn()

      await widget.executePluginRepositoryOperation(zenodo, operation, {})

      expect(widget.showTargetNotification).toHaveBeenCalledWith(
        `Zenodo completed the ${operation} operation.`,
        'https://zenodo.org/uploads/123',
        10000,
      )
      expect(messageService.info).not.toHaveBeenCalled()
    },
  )

  it('does not offer the Zenodo deposition link after synchronization', async () => {
    const { widget, providerService, messageService } = createWidget()
    const zenodo = {
      ...repository,
      providerId: 'zenodo',
      title: 'Zenodo',
    }
    providerService.getProviderForRepository = jest.fn(() => ({
      id: 'zenodo',
      displayName: 'Zenodo',
    }))
    providerService.executeForRepository = jest.fn().mockResolvedValue({
      landingPage: 'https://zenodo.org/uploads/123',
    })
    widget.runRepositoryOperation = jest.fn(async (
      _repository: DataRepositoryConfig,
      _operation: string,
      task: () => Promise<unknown>,
    ) => task())
    widget.showTargetNotification = jest.fn()
    widget.roCrateLoader = { refresh: jest.fn().mockResolvedValue(undefined) }
    widget.loadData = jest.fn().mockResolvedValue(undefined)

    await widget.executePluginRepositoryOperation(zenodo, 'sync', {})

    expect(widget.showTargetNotification).not.toHaveBeenCalled()
    expect(messageService.info).toHaveBeenCalledWith(
      'Zenodo completed the sync operation.',
    )
  })

  it.each([
    {
      providerId: 'dataverse',
      handler: 'handlePluginDataverseSync',
      service: 'nativeExportService',
      serviceMethod: 'syncDataverseWithProvider',
      result: {
        target: 'https://demo.dataverse.org/dataset.xhtml?id=42',
        downloadedFileCount: 1,
        replacedFileCount: 2,
        keptLocalFileCount: 3,
      },
    },
    {
      providerId: 'arp',
      handler: 'handlePluginArpSync',
      service: 'arpExportService',
      serviceMethod: 'syncArpWithProvider',
      result: {
        target: 'https://repository.example/dataset/42',
        downloadedFileCount: 1,
        replacedFileCount: 2,
        removedRemoteFileCount: 3,
        unmappedEntityIds: [],
      },
    },
  ])('does not offer a repository link after $providerId synchronization', async ({
    providerId,
    handler,
    service,
    serviceMethod,
    result,
  }) => {
    const { widget, messageService } = createWidget()
    const syncRepository = { ...repository, providerId }
    const exportTarget = {
      pid: '42',
      target: result.target,
      repository: syncRepository.baseUrl,
      mappingFile: 'mapping.json',
      syncType: 'create',
    }
    widget[service] = { [serviceMethod]: jest.fn().mockResolvedValue(result) }
    widget.runRepositoryOperation = jest.fn(async (
      _repository: DataRepositoryConfig,
      _operation: string,
      task: () => Promise<unknown>,
    ) => task())
    widget.showTargetNotification = jest.fn()

    await widget[handler](syncRepository, exportTarget, 'complete')

    expect(widget.showTargetNotification).not.toHaveBeenCalled()
    expect(messageService.info).toHaveBeenCalledTimes(1)
  })
})
