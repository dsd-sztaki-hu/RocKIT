// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { CommandService } from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import { FileService } from '@theia/filesystem/lib/browser/file-service'
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service'
import type { CrosswalkRegistry } from 'crosswalk-manager/lib/browser/crosswalk-registry'

import { RepositoryProviderRegistry } from './repository-provider-registry'
import { RepositoryProviderService } from './repository-provider-service'
import { RepositoryCrosswalkService } from './services/repository-crosswalk-service'
import { RepositoryOperationProgressService } from './repository-operation-progress'
import { LoadMaskService } from 'rockit-loadmask/lib/browser/loadmask-service'
import arpRohubCrosswalk = require('./crosswalks/arp-rohub-crosswalk.json')
import schemaInvenioCrosswalk = require('./crosswalks/schema-org-invenio-crosswalk.json')

jest.mock('@theia/workspace/lib/browser/workspace-service', () => ({
  WorkspaceService: class WorkspaceService {},
}))
jest.mock('./services/repository-crosswalk-service', () => ({
  RepositoryCrosswalkService: class RepositoryCrosswalkService {},
}))
jest.mock('app-state/lib/browser/state/app-state-service', () => ({
  AppStateService: class AppStateService {},
}))
jest.mock('save-ro-crate/lib/browser/ro-crate-persistence-service', () => ({
  RoCratePersistenceService: class RoCratePersistenceService {},
}))

function attachSyncPersistence(service: RepositoryProviderService, crate: Record<string, unknown>) {
  const appState = { roCrate: crate, dirty: false }
  const persistCrate = jest.fn(async (_root: URI, nextCrate: Record<string, unknown>) => {
    expect(appState.roCrate).toBe(nextCrate)
    expect(appState.dirty).toBe(true)
    appState.dirty = false
  })
  Object.assign(service, { appStateService: appState, roCratePersistenceService: { write: persistCrate } })
  return { appState, persistCrate }
}

describe('RepositoryProviderService', () => {
  const createService = () => {
    const registry = new RepositoryProviderRegistry()
    registry.register({
      id: 'test-repository',
      displayName: 'Test Repository',
      extensionId: 'rockit.test-repository-provider',
      protocolVersion: '1.0',
      operations: { create: 'rockit.testRepository.create' },
    })

    const executeCommand = jest.fn().mockResolvedValue({ remoteId: 'test-123' })
    const commandService = { executeCommand } as unknown as CommandService
    const readCrosswalk = jest.fn().mockResolvedValue(undefined)
    const crosswalkRegistryService = {
      read: readCrosswalk,
    } as unknown as CrosswalkRegistry

    return {
      service: new RepositoryProviderService(
        registry,
        commandService,
        crosswalkRegistryService,
        {} as RepositoryCrosswalkService,
        {} as FileService,
        {} as WorkspaceService,
      ),
      executeCommand,
      readCrosswalk,
    }
  }

  it('routes an operation to the command registered by the provider', async () => {
    const { service, executeCommand } = createService()
    const input = { title: 'Boundary test' }

    await expect(
      service.execute({ providerId: 'test-repository', operation: 'create', input }),
    ).resolves.toEqual({ remoteId: 'test-123' })
    expect(executeCommand).toHaveBeenCalledWith('rockit.testRepository.create', input)
  })

  it('passes a separate progress context to plugins and retains the overlay for application completion', async () => {
    const { service, executeCommand } = createService()
    const masks = new LoadMaskService()
    const progress = new RepositoryOperationProgressService()
    Object.assign(progress, { loadMaskService: masks })
    Object.assign(service, { operationProgressService: progress })
    const repository = { id: 'connection', providerId: 'test-repository', title: 'Test', baseUrl: 'https://example.invalid' }
    executeCommand.mockImplementation(async (_command, input) => {
      expect(input.operationId).toBe('checkpoint-id')
      expect(input.progressContext.operationId).not.toBe('checkpoint-id')
      service.reportOperationProgress({ ...input.progressContext, message: 'Uploading file', completedSteps: 1, totalSteps: 3 })
      expect(masks.state).toMatchObject({ visible: true, message: 'Uploading file', progress: { worked: 1, total: 3 } })
      return { remoteId: 'test-123' }
    })
    await service.withOperationProgress(repository, 'create', async () => {
      await service.executeForRepository(repository, 'create', { repository, operationId: 'checkpoint-id' })
      expect(masks.state.visible).toBe(true)
      expect(masks.state.message).toBe('Updating local repository data...')
    })
    expect(masks.state.visible).toBe(false)
  })

  it('validates the selected crosswalk and sends only its id to providers', async () => {
    const { service, executeCommand, readCrosswalk } = createService()
    const document = { id: 'test-crosswalk', name: 'Test Crosswalk' }
    readCrosswalk.mockResolvedValue(document)
    const repository = {
      id: 'connection-1',
      title: 'My Test Repository',
      baseUrl: 'https://example.invalid',
      providerId: 'test-repository',
    }

    await service.executeForRepository(repository, 'create', {
      repository,
      crosswalkId: 'test-crosswalk',
    })

    expect(readCrosswalk).toHaveBeenCalledWith('test-crosswalk')
    expect(executeCommand).toHaveBeenCalledWith('rockit.testRepository.create', {
      repository,
      crosswalkId: 'test-crosswalk',
    })
  })

  it('rejects an unknown provider', async () => {
    const { service, executeCommand } = createService()

    await expect(
      service.execute({ providerId: 'missing', operation: 'create' }),
    ).rejects.toThrow("Repository provider 'missing' is not registered")
    expect(executeCommand).not.toHaveBeenCalled()
  })

  it('rejects an operation the provider did not declare', async () => {
    const { service, executeCommand } = createService()

    await expect(
      service.execute({ providerId: 'test-repository', operation: 'import' }),
    ).rejects.toThrow("Repository provider 'test-repository' does not support 'import'")
    expect(executeCommand).not.toHaveBeenCalled()
  })

  it('resolves capabilities and executes through an associated repository connection', async () => {
    const { service, executeCommand } = createService()
    const repository = {
      id: 'connection-1',
      title: 'My Test Repository',
      baseUrl: 'https://example.invalid',
      providerId: 'test-repository',
    }

    expect(service.supports(repository, 'create')).toBe(true)
    expect(service.supports(repository, 'import')).toBe(false)
    await expect(
      service.executeForRepository(repository, 'create', { title: 'Dataset' }),
    ).resolves.toEqual({ remoteId: 'test-123' })
    expect(executeCommand).toHaveBeenCalledWith('rockit.testRepository.create', {
      title: 'Dataset',
    })
  })

  it('keeps legacy repository connections outside plugin dispatch', async () => {
    const { service, executeCommand } = createService()
    const repository = {
      id: 'legacy-connection',
      title: 'Existing Repository',
      baseUrl: 'https://example.invalid',
    }

    expect(service.getProviderForRepository(repository)).toBeUndefined()
    expect(service.supports(repository, 'create')).toBe(false)
    await expect(service.executeForRepository(repository, 'create')).rejects.toThrow(
      "Repository connection 'legacy-connection' is not associated with an extension provider",
    )
    expect(executeCommand).not.toHaveBeenCalled()
  })

  it('maps Zenodo export metadata before invoking the provider', async () => {
    const registry = new RepositoryProviderRegistry()
    registry.register({
      id: 'zenodo', displayName: 'Zenodo', extensionId: 'SZTAKI-DSD.zenodo-repository-provider',
      protocolVersion: '1.0', operations: { create: 'rockit.zenodo.create' },
    })
    const calls: string[] = []
    const executeCommand = jest.fn(async () => {
      calls.push('provider')
      return { remoteId: '42' }
    })
    const crosswalkService = {
      prepareRepositoryMetadata: jest.fn(async () => {
        calls.push('map')
        return {
          crosswalkId: 'example',
          metadata: { title: 'Mapped title', creators: [{ name: 'Alice' }] },
        }
      }),
    }
    const fileService = {
      readFile: jest.fn(async () => ({ value: { toString: () => JSON.stringify({ '@graph': [] }) } })),
    }
    const workspaceService = { tryGetRoots: () => [{ resource: new URI('file:///workspace') }] }
    const service = new RepositoryProviderService(
      registry,
      { executeCommand } as unknown as CommandService,
      {
        read: async () => ({ id: 'example' }),
        list: async () => [{
          id: 'example', name: 'Example', fileName: 'example.json',
          sourceFileName: 'example.json', repositories: ['zenodo'],
        }],
      } as unknown as CrosswalkRegistry,
      crosswalkService as unknown as RepositoryCrosswalkService,
      fileService as unknown as FileService,
      workspaceService as unknown as WorkspaceService,
    )
    const repository = {
      id: 'zenodo-connection', title: 'Zenodo', baseUrl: 'https://zenodo.org',
      providerId: 'zenodo',
    }

    await service.executeForRepository(repository, 'create', {
      repository, crosswalkId: 'example',
    })

    expect(calls).toEqual(['map', 'provider'])
    expect(executeCommand).toHaveBeenCalledWith('rockit.zenodo.create', {
      repository,
      crosswalkId: 'example',
      repositoryMetadata: { title: 'Mapped title', creators: [{ name: 'Alice' }] },
    })
  })

  it('passes root metadata through without a crosswalk before Zenodo export', async () => {
    const registry = new RepositoryProviderRegistry()
    registry.register({
      id: 'zenodo', displayName: 'Zenodo', extensionId: 'SZTAKI-DSD.zenodo-repository-provider',
      protocolVersion: '1.0', operations: { create: 'rockit.zenodo.create' },
    })
    const executeCommand = jest.fn().mockResolvedValue({ remoteId: '42' })
    const crosswalkService = { prepareRepositoryMetadata: jest.fn() }
    const crate = { '@graph': [{ '@id': './', '@type': 'Dataset', title: 'Native title', creators: [{ name: 'Alice' }] }] }
    const service = new RepositoryProviderService(
      registry,
      { executeCommand } as unknown as CommandService,
      { read: jest.fn(), list: async () => [] } as unknown as CrosswalkRegistry,
      crosswalkService as unknown as RepositoryCrosswalkService,
      { readFile: async () => ({ value: { toString: () => JSON.stringify(crate) } }) } as unknown as FileService,
      { tryGetRoots: () => [{ resource: new URI('file:///workspace') }] } as unknown as WorkspaceService,
    )
    const repository = {
      id: 'zenodo-connection', title: 'Zenodo', baseUrl: 'https://zenodo.org', providerId: 'zenodo',
    }

    await service.executeForRepository(repository, 'create', { repository })

    expect(crosswalkService.prepareRepositoryMetadata).not.toHaveBeenCalled()
    expect(executeCommand).toHaveBeenCalledWith('rockit.zenodo.create', {
      repository,
      repositoryMetadata: { title: 'Native title', creators: [{ name: 'Alice' }] },
    })
  })

  it('passes selected Zenodo crosswalk output to the InvenioRDM provider', async () => {
    const registry = new RepositoryProviderRegistry()
    registry.register({
      id: 'invenio', displayName: 'InvenioRDM',
      extensionId: 'SZTAKI-DSD.invenio-repository-provider', protocolVersion: '1.0',
      operations: { create: 'rockit.invenio.create', update: 'rockit.invenio.update' },
    })
    const executeCommand = jest.fn().mockResolvedValue({ remoteId: 'abc12-def34' })
    const crate = { '@context': 'https://w3id.org/ro/crate/1.1/context', '@graph': [
      { '@id': './', '@type': 'Dataset', name: 'Crosswalk dataset', description: 'Example',
        datePublished: '2026-12-09', author: { '@id': '#ada' } },
      { '@id': '#ada', '@type': 'Person', name: 'Ada Lovelace' },
    ] }
    const service = new RepositoryProviderService(
      registry,
      { executeCommand } as unknown as CommandService,
      { read: jest.fn(async () => schemaInvenioCrosswalk) } as unknown as CrosswalkRegistry,
      {} as RepositoryCrosswalkService,
      { readFile: async () => ({ value: { toString: () => JSON.stringify(crate) } }) } as unknown as FileService,
      { tryGetRoots: () => [{ resource: new URI('file:///workspace') }] } as unknown as WorkspaceService,
    )
    const repository = { id: 'invenio-connection', title: 'InvenioRDM',
      baseUrl: 'https://repo.example.org', providerId: 'invenio' }
    await service.executeForRepository(repository, 'create', {
      repository, crosswalkId: 'schema-org-invenio', title: 'Form override',
    })
    expect(executeCommand).toHaveBeenCalledWith('rockit.invenio.create', expect.objectContaining({
      repository, crosswalkId: 'schema-org-invenio', title: 'Form override',
      repositoryMetadata: expect.objectContaining({
        title: 'Crosswalk dataset', publication_date: '2026-12-09',
        upload_type: 'dataset', creators: [{ name: 'Ada Lovelace' }],
      }),
    }))
    await service.executeForRepository(repository, 'update', {
      repository, exportTarget: { pid: 'abc12-def34', mappingFile: 'invenio-abc12-def34-mapping.json',
        crosswalkFile: 'schema-org-invenio' }, crosswalkId: 'schema-org-invenio',
    })
    expect(executeCommand).toHaveBeenCalledWith('rockit.invenio.update', expect.objectContaining({
      repository, crosswalkId: 'schema-org-invenio',
      repositoryMetadata: expect.objectContaining({ title: 'Crosswalk dataset', upload_type: 'dataset' }),
    }))
  })

  it('builds the ROHub annotation in the application before invoking the provider', async () => {
    const registry = new RepositoryProviderRegistry()
    registry.register({
      id: 'rohub', displayName: 'ROHub', extensionId: 'SZTAKI-DSD.rohub-repository-provider',
      protocolVersion: '1.0', operations: { create: 'rockit.rohub.create' },
    })
    const executeCommand = jest.fn().mockResolvedValue({ remoteId: 'ro-id' })
    const crate = { '@context': { title: 'http://purl.org/dc/terms/title' }, '@graph': [
      { '@id': './', '@type': 'Dataset', title: 'ARP title' },
    ] }
    const crosswalk = {
      id: 'arp-rohub', name: 'ARP - ROHub', crosswalks: { arpRoCrateToSchemaOrg: { mappings: [{
        id: 'rohub.title', scope: 'root', sourceProperty: 'http://purl.org/dc/terms/title',
        targetProperty: 'https://schema.org/name', operation: 'copy',
      }] } },
    }
    const service = new RepositoryProviderService(
      registry,
      { executeCommand } as unknown as CommandService,
      { read: jest.fn(async () => crosswalk), list: async () => [] } as unknown as CrosswalkRegistry,
      {} as RepositoryCrosswalkService,
      { readFile: async () => ({ value: { toString: () => JSON.stringify(crate) } }) } as unknown as FileService,
      { tryGetRoots: () => [{ resource: new URI('file:///workspace') }] } as unknown as WorkspaceService,
    )
    const repository = {
      id: 'rohub-connection', title: 'ROHub', baseUrl: 'https://api.rohub.org', providerId: 'rohub',
    }

    await service.executeForRepository(repository, 'create', { repository, crosswalkId: 'arp-rohub' })

    expect(executeCommand).toHaveBeenCalledWith('rockit.rohub.create', expect.objectContaining({
      repository, crosswalkId: 'arp-rohub',
      annotationBody: expect.objectContaining({
        '@graph': [expect.objectContaining({ 'https://schema.org/name': 'ARP title' })],
      }),
    }))
  })

  it('finishes ROHub Sync by writing mapped metadata and advancing the existing export record', async () => {
    const registry = new RepositoryProviderRegistry()
    registry.register({ id: 'rohub', displayName: 'ROHub', extensionId: 'SZTAKI-DSD.rohub-repository-provider',
      protocolVersion: '1.0', operations: { sync: 'rockit.rohub.sync' } })
    const repository = { id: 'rohub-connection', title: 'ROHub', baseUrl: 'https://api.rohub.org', providerId: 'rohub' }
    const crate = { '@context': ['https://w3id.org/ro/crate/1.1/context', {
      title: 'http://purl.org/dc/terms/title',
      author: 'http://purl.org/dc/terms/creator',
      authorName: 'https://dataverse.org/schema/citation/authorName',
      agentIdentifier: 'http://purl.org/spar/datacite/AgentIdentifier',
    }], '@graph': [
      { '@id': './', '@type': 'Dataset', title: 'Local title', author: { '@id': '#author-1' } },
      { '@id': '#author-1', '@type': 'Person', authorName: 'Old name',
        agentIdentifier: 'https://orcid.org/0000-0001-2345-6789', localOnly: 'preserve me' },
    ] }
    const log = [{ recordId: 'record-a', pid: '11111111-1111-4111-8111-111111111111',
      target: 'https://w3id.org/ro-id/11111111-1111-4111-8111-111111111111', repository: 'https://api.rohub.org',
      repositoryId: repository.id, syncType: 'create', status: 'success',
      lastSuccessfulActionAt: '2026-11-24T00:00:00Z', crosswalkFile: 'arp-rohub' }]
    const files = new Map([
      ['file:///workspace/ro-crate-metadata.json', JSON.stringify(crate)],
      ['file:///workspace/.rockit/export-log.json', JSON.stringify(log)],
    ])
    const fileService = { readFile: jest.fn(async (uri: URI) => ({ value: { toString: () => files.get(uri.toString()) } })),
      writeFile: jest.fn(async (uri: URI, content: { toString: () => string }) => { files.set(uri.toString(), content.toString()) }) }
    const executeCommand = jest.fn().mockResolvedValue({
      remoteId: log[0].pid, recordId: 'record-a', landingPage: log[0].target, metadataSource: 'complete',
      nativeMetadata: { title: 'Remote title', keywords: [], researchAreas: ['Physics'],
        authors: [{ name: 'New name', orcid: '0000-0001-2345-6789', email: 'remote@example.org' }] },
      remoteCrate: { '@context': 'https://w3id.org/ro/crate/1.2/context', '@graph': [
        { '@id': 'https://w3id.org/ro-id/example',
          '@type': ['Dataset', 'http://purl.org/wf4ever/ro#ResearchObject'], title: 'Generated title' },
        { '@id': 'http://w3id.org/ro-id/rohub/model#global-person',
          '@type': ['http://purl.org/dc/terms/creator', 'https://schema.org/Person'],
          'https://dataverse.org/schema/citation/authorName': 'Generated person' },
      ] },
      resources: [], rohubFileState: { version: 2, files: {} }, downloadedFileCount: 0,
    })
    const service = new RepositoryProviderService(registry,
      { executeCommand } as unknown as CommandService,
      { read: async () => arpRohubCrosswalk } as unknown as CrosswalkRegistry,
      {} as RepositoryCrosswalkService, fileService as unknown as FileService,
      { tryGetRoots: () => [{ resource: new URI('file:///workspace') }] } as unknown as WorkspaceService)

    await service.executeForRepository(repository, 'sync', { repository, crosswalkId: 'arp-rohub' })
    const syncedCrate = JSON.parse(files.get('file:///workspace/ro-crate-metadata.json') || '{}')
    expect(syncedCrate['@graph'][0]).toMatchObject({
      '@id': './', '@type': 'Dataset', title: 'Remote title', author: { '@id': '#author-1' },
    })
    expect(syncedCrate['@graph'][0]['http://purl.org/dc/terms/subject']).toBeUndefined()
    expect(syncedCrate['@graph'][1]).toMatchObject({
      '@id': '#author-1', '@type': 'Person', authorName: 'Old name', localOnly: 'preserve me',
    })
    expect(syncedCrate['@graph'][1]['https://schema.org/email']).toBeUndefined()
    expect(syncedCrate['@graph']).toHaveLength(2)
    expect(JSON.stringify(syncedCrate)).not.toContain('rohub/model#global-person')
    expect(JSON.stringify(syncedCrate)).not.toContain('wf4ever')
    expect(JSON.parse(files.get('file:///workspace/.rockit/export-log.json') || '[]')[0]).toMatchObject({
      recordId: 'record-a', syncType: 'sync', status: 'success',
      rohubFileState: { version: 2, files: {} },
    })
  })

  it('maps imported Zenodo metadata after the provider returns and before opening the workspace', async () => {
    const registry = new RepositoryProviderRegistry()
    registry.register({
      id: 'zenodo', displayName: 'Zenodo', extensionId: 'SZTAKI-DSD.zenodo-repository-provider',
      protocolVersion: '1.0', operations: { import: 'rockit.zenodo.import' },
    })
    const calls: string[] = []
    const executeCommand = jest.fn(async () => {
      calls.push('provider')
      return {
        importedWorkspaceUri: 'file:///imports/zenodo-42',
        remoteId: '42', landingPage: 'https://zenodo.org/uploads/42', mappingFile: 'mapping.json',
        crate: { '@graph': [{ '@id': './', name: 'Original' }] },
        repositoryMetadata: { title: 'Remote title' },
      }
    })
    const crosswalkService = {
      applyRepositoryMetadata: jest.fn(async () => {
        calls.push('map')
        return { crate: { '@graph': [{ '@id': './', name: 'Original', title: 'Remote title' }] }, updatedFields: ['title'] }
      }),
    }
    const fileService = {
      readFile: jest.fn(async () => ({ value: { toString: () => '[]' } })),
      writeFile: jest.fn(async () => { calls.push('write') }),
    }
    const workspaceService = {
      tryGetRoots: () => [],
      open: jest.fn(() => { calls.push('open') }),
    }
    const service = new RepositoryProviderService(
      registry,
      { executeCommand } as unknown as CommandService,
      { read: async () => ({ id: 'example' }) } as unknown as CrosswalkRegistry,
      crosswalkService as unknown as RepositoryCrosswalkService,
      fileService as unknown as FileService,
      workspaceService as unknown as WorkspaceService,
    )
    const repository = {
      id: 'zenodo-connection', title: 'Zenodo', baseUrl: 'https://zenodo.org',
      providerId: 'zenodo',
    }

    const result = await service.executeForRepository(repository, 'import', {
      repository, crosswalkId: 'example',
    })

    expect(calls).toEqual(['provider', 'map', 'write', 'write', 'open'])
    expect(result).toMatchObject({ openedWorkspace: true, remoteId: '42' })
    expect(result).not.toHaveProperty('crate')
  })

  it('preserves the imported RO-Crate without a crosswalk', async () => {
    const registry = new RepositoryProviderRegistry()
    registry.register({
      id: 'zenodo', displayName: 'Zenodo', extensionId: 'SZTAKI-DSD.zenodo-repository-provider',
      protocolVersion: '1.0', operations: { import: 'rockit.zenodo.import' },
    })
    const crate = { '@graph': [{ '@id': './', name: 'Unmapped title' }] }
    const applyRepositoryMetadata = jest.fn()
    const writeFile = jest.fn()
    const service = new RepositoryProviderService(
      registry,
      { executeCommand: async () => ({
        importedWorkspaceUri: 'file:///imports/zenodo-42', remoteId: '42',
        crate, repositoryMetadata: { title: 'Remote title' },
      }) } as unknown as CommandService,
      { read: jest.fn() } as unknown as CrosswalkRegistry,
      { applyRepositoryMetadata } as unknown as RepositoryCrosswalkService,
      { readFile: async () => ({ value: { toString: () => '[]' } }), writeFile } as unknown as FileService,
      { open: jest.fn() } as unknown as WorkspaceService,
    )
    const repository = {
      id: 'zenodo-connection', title: 'Zenodo', baseUrl: 'https://zenodo.org', providerId: 'zenodo',
    }

    await service.executeForRepository(repository, 'import', { repository })

    expect(applyRepositoryMetadata).not.toHaveBeenCalled()
    expect(JSON.parse(writeFile.mock.calls[0][1].toString())).toEqual(crate)
  })

  it('maps InvenioRDM metadata into the imported RO-Crate and opens the workspace', async () => {
    const registry = new RepositoryProviderRegistry()
    registry.register({
      id: 'invenio', displayName: 'InvenioRDM',
      extensionId: 'SZTAKI-DSD.invenio-repository-provider', protocolVersion: '1.0',
      operations: { import: 'rockit.invenio.import' },
    })
    const crate = { '@graph': [{ '@id': './', name: 'Uploaded title' }] }
    const repositoryMetadata = { title: 'Repository title', keywords: ['research'] }
    const executeCommand = jest.fn(async () => ({
      importedWorkspaceUri: 'file:///imports/invenio-abc12', remoteId: 'abc12',
      landingPage: 'https://repo.example.org/records/abc12',
      mappingFile: 'invenio-abc12-mapping.json', crate, repositoryMetadata,
    }))
    const applyRepositoryMetadata = jest.fn(async () => ({
      crate: { '@graph': [{ '@id': './', name: 'Repository title' }] },
    }))
    const writeFile = jest.fn()
    const open = jest.fn()
    const service = new RepositoryProviderService(
      registry,
      { executeCommand } as unknown as CommandService,
      { read: async () => schemaInvenioCrosswalk } as unknown as CrosswalkRegistry,
      { applyRepositoryMetadata } as unknown as RepositoryCrosswalkService,
      { readFile: async () => ({ value: { toString: () => '[]' } }), writeFile } as unknown as FileService,
      { open } as unknown as WorkspaceService,
    )
    const repository = { id: 'repo-1', title: 'InvenioRDM',
      baseUrl: 'https://repo.example.org', providerId: 'invenio' }
    const result = await service.executeForRepository(repository, 'import', {
      repository, recordUrl: 'https://repo.example.org/records/abc12', crosswalkId: 'schema-org-invenio',
    })
    expect(executeCommand).toHaveBeenCalledWith('rockit.invenio.import', expect.objectContaining({
      crosswalkId: 'schema-org-invenio',
    }))
    expect(applyRepositoryMetadata).toHaveBeenCalledWith({
      repositoryType: 'zenodo', crosswalkId: 'schema-org-invenio', crate, metadata: repositoryMetadata,
    })
    expect(JSON.parse(writeFile.mock.calls[0][1].toString()))
      .toEqual({ '@graph': [{ '@id': './', name: 'Repository title' }] })
    expect(open).toHaveBeenCalled()
    expect(result).toMatchObject({ remoteId: 'abc12', openedWorkspace: true })
  })

  it('maps remote metadata before applying the selected sync merge policy', async () => {
    const registry = new RepositoryProviderRegistry()
    registry.register({
      id: 'zenodo', displayName: 'Zenodo', extensionId: 'SZTAKI-DSD.zenodo-repository-provider',
      protocolVersion: '1.0', operations: { sync: 'rockit.zenodo.sync' },
    })
    const localCrate = {
      '@graph': [{ '@id': './', name: 'Local title' }, { '@id': '#local', name: 'Local only' }],
    }
    const remoteCrate = { '@graph': [{ '@id': './', name: 'Uploaded title' }] }
    const executeCommand = jest.fn(async () => ({
      remoteId: '42', landingPage: 'https://zenodo.org/uploads/42', mappingFile: 'mapping.json',
      localCrate, remoteCrate, repositoryMetadata: { title: 'Remote title' },
      metadataSource: 'local-additions',
    }))
    const crosswalkService = {
      applyRepositoryMetadata: jest.fn(async () => ({
        crate: { '@graph': [{ '@id': './', name: 'Uploaded title', title: 'Remote title' }] },
        updatedFields: ['title'],
      })),
    }
    const writes: string[] = []
    const fileService = {
      readFile: jest.fn(async () => ({ value: { toString: () => '[]' } })),
      writeFile: jest.fn(async (_uri, content) => { writes.push(content.toString()) }),
    }
    const service = new RepositoryProviderService(
      registry,
      { executeCommand } as unknown as CommandService,
      { read: async () => ({ id: 'example' }) } as unknown as CrosswalkRegistry,
      crosswalkService as unknown as RepositoryCrosswalkService,
      fileService as unknown as FileService,
      { tryGetRoots: () => [{ resource: new URI('file:///workspace') }] } as unknown as WorkspaceService,
    )
    const repository = {
      id: 'zenodo-connection', title: 'Zenodo', baseUrl: 'https://zenodo.org',
      providerId: 'zenodo',
    }

    const { appState, persistCrate } = attachSyncPersistence(service, localCrate)
    const result = await service.executeForRepository(repository, 'sync', {
      repository, crosswalkId: 'example',
    })

    expect(crosswalkService.applyRepositoryMetadata).toHaveBeenCalledWith({
      repositoryType: 'zenodo', crosswalkId: 'example', crate: remoteCrate,
      metadata: { title: 'Remote title' },
    })
    expect(persistCrate).toHaveBeenCalledWith(new URI('file:///workspace'), appState.roCrate)
    expect(appState.dirty).toBe(false)
    expect(fileService.writeFile.mock.calls.every(([uri]) => uri.path.base !== 'ro-crate-metadata.json')).toBe(true)
    const savedCrate = appState.roCrate
    expect(savedCrate['@graph']).toEqual([
      { '@id': './', name: 'Uploaded title', title: 'Remote title' },
      { '@id': '#local', name: 'Local only' },
    ])
    expect(result).toMatchObject({ updatedMetadataFields: ['title'] })
  })

  it('merges the remote RO-Crate without mapping when sync has no crosswalk', async () => {
    const registry = new RepositoryProviderRegistry()
    registry.register({
      id: 'zenodo', displayName: 'Zenodo', extensionId: 'SZTAKI-DSD.zenodo-repository-provider',
      protocolVersion: '1.0', operations: { sync: 'rockit.zenodo.sync' },
    })
    const localCrate = { '@graph': [{ '@id': './', name: 'Local' }] }
    const remoteCrate = { '@graph': [{ '@id': './', name: 'Remote' }] }
    const applyRepositoryMetadata = jest.fn()
    const writeFile = jest.fn()
    const service = new RepositoryProviderService(
      registry,
      { executeCommand: async () => ({
        remoteId: '42', metadataSource: 'complete', localCrate, remoteCrate,
        repositoryMetadata: { title: 'Ignored without a crosswalk' },
      }) } as unknown as CommandService,
      { read: jest.fn() } as unknown as CrosswalkRegistry,
      { applyRepositoryMetadata } as unknown as RepositoryCrosswalkService,
      { readFile: async () => ({ value: { toString: () => '[]' } }), writeFile } as unknown as FileService,
      { tryGetRoots: () => [{ resource: new URI('file:///workspace') }] } as unknown as WorkspaceService,
    )
    const repository = {
      id: 'zenodo-connection', title: 'Zenodo', baseUrl: 'https://zenodo.org', providerId: 'zenodo',
    }

    const { appState, persistCrate } = attachSyncPersistence(service, localCrate)
    const result = await service.executeForRepository(repository, 'sync', { repository })

    expect(applyRepositoryMetadata).not.toHaveBeenCalled()
    expect(appState.roCrate).toEqual(remoteCrate)
    expect(persistCrate).toHaveBeenCalledWith(new URI('file:///workspace'), appState.roCrate)
    expect(result).toMatchObject({ updatedMetadataFields: [] })

    const logWritesBeforeFailure = writeFile.mock.calls.length
    persistCrate.mockRejectedValueOnce(new Error('Disk unavailable'))
    await expect(service.executeForRepository(repository, 'sync', { repository }))
      .rejects.toThrow('Disk unavailable')
    expect(appState.dirty).toBe(true)
    expect(appState.roCrate).toEqual(remoteCrate)
    expect(writeFile).toHaveBeenCalledTimes(logWritesBeforeFailure)
  })

  it('applies the selected InvenioRDM crosswalk during sync', async () => {
    const registry = new RepositoryProviderRegistry()
    registry.register({
      id: 'invenio', displayName: 'InvenioRDM',
      extensionId: 'SZTAKI-DSD.invenio-repository-provider', protocolVersion: '1.0',
      operations: { sync: 'rockit.invenio.sync' },
    })
    const localCrate = { '@graph': [{ '@id': './', name: 'Local title' }] }
    const remoteCrate = { '@graph': [{ '@id': './', name: 'Uploaded title' }] }
    const repositoryMetadata = { title: 'Repository title', keywords: ['research'] }
    const executeCommand = jest.fn(async () => ({
      remoteId: 'abc12', landingPage: 'https://repo.example.org/uploads/abc12',
      mappingFile: 'invenio-abc12-mapping.json', metadataSource: 'complete',
      localCrate, remoteCrate, repositoryMetadata,
    }))
    const applyRepositoryMetadata = jest.fn(async () => ({
      crate: { '@graph': [{ '@id': './', name: 'Repository title' }] },
      updatedFields: ['title'],
    }))
    const fileService = {
      readFile: jest.fn(async () => ({ value: { toString: () => '[]' } })),
      writeFile: jest.fn(),
    }
    const service = new RepositoryProviderService(
      registry,
      { executeCommand } as unknown as CommandService,
      { read: async () => schemaInvenioCrosswalk } as unknown as CrosswalkRegistry,
      { applyRepositoryMetadata } as unknown as RepositoryCrosswalkService,
      fileService as unknown as FileService,
      { tryGetRoots: () => [{ resource: new URI('file:///workspace') }] } as unknown as WorkspaceService,
    )
    const repository = { id: 'repo-1', title: 'InvenioRDM',
      baseUrl: 'https://repo.example.org', providerId: 'invenio' }
    const { appState } = attachSyncPersistence(service, localCrate)
    const result = await service.executeForRepository(repository, 'sync', {
      repository, syncMode: 'complete', crosswalkId: 'schema-org-invenio',
    })
    expect(executeCommand).toHaveBeenCalledWith('rockit.invenio.sync', expect.objectContaining({
      repository, syncMode: 'complete', crosswalkId: 'schema-org-invenio',
    }))
    expect(applyRepositoryMetadata).toHaveBeenCalledWith({
      repositoryType: 'zenodo', crosswalkId: 'schema-org-invenio',
      crate: remoteCrate, metadata: repositoryMetadata,
    })
    expect(appState.roCrate['@graph']).toEqual([{ '@id': './', name: 'Repository title' }])
    expect(result).toMatchObject({ updatedMetadataFields: ['title'] })
  })
})
