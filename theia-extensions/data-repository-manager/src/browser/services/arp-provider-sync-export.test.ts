// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'
import { TextDecoder, TextEncoder } from 'node:util'

import {
  ArpProviderSyncResult,
  ArpRoCrateExportService,
  PreparedArpSyncExport,
} from './arp-ro-crate-export-service'
import { ExportLogEntry } from './export-log'

jest.mock('@theia/workspace/lib/browser', () => ({ WorkspaceService: class WorkspaceService {} }))
jest.mock('app-state/lib/browser/state/app-state-service', () => ({ AppStateService: class AppStateService {} }))
jest.mock('save-ro-crate/lib/browser/ro-crate-persistence-service', () => ({
  RoCratePersistenceService: class RoCratePersistenceService {},
}))

function fixture() {
  const root = new URI('file:///workspace')
  const pid = 'hdl:21.15109/ARP/EXAMPLE'
  const remoteId = `https://w3id.org/arp/ro-id/${pid}/file/11`
  const localCrate = { '@graph': [
    { '@id': './', '@type': 'Dataset', name: 'Local' },
  ] }
  const remoteCrate = { '@graph': [
    { '@id': './', '@type': 'Dataset', name: 'Remote', hasPart: [{ '@id': remoteId }] },
    { '@id': remoteId, '@type': 'File', name: 'new.txt', hash: '900150983cd24fb0d6963f7d28e17f72' },
  ] }
  const exportLogEntry: ExportLogEntry = {
    target: `https://repo.example.org/dataset.xhtml?persistentId=${pid}`,
    repository: 'https://repo.example.org', mappingFile: 'mapping.json',
    crosswalkFile: 'crosswalk-id',
    syncType: 'update', status: 'success',
  }
  const plan: PreparedArpSyncExport = {
    pid,
    target: exportLogEntry.target,
    localCrate,
    remoteCrate,
    exportLogEntry,
    mappingFileName: 'mapping.json',
    initialMetadataMapping: { './': './' },
    metadataMapping: { './': './' },
    relocatedLocalIds: {},
    metadataMode: 'remote-additions',
    files: [{
      remoteId, remoteFileId: 11, localId: 'new.txt', localPath: 'new.txt',
      targetUri: 'file:///workspace/new.txt', targetParentUri: 'file:///workspace',
      md5: '900150983cd24fb0d6963f7d28e17f72', kind: 'new',
    }],
    keptLocalFileCount: 0,
    removedRemoteFileCount: 0,
  }
  const appendExportLog = jest.fn(async (
    _rootUri: URI, _entry: ExportLogEntry,
  ) => undefined)
  const saveEntityIdMapping = jest.fn(async (
    _rootUri: URI, _mappingFile: string, _mapping: Record<string, string>,
  ) => undefined)
  const writeFile = jest.fn(async () => undefined)
  const appState = { roCrate: localCrate, dirty: false, roCrateStructuralErrors: [] }
  const persistCrate = jest.fn(async (_rootUri: URI, crate: Record<string, unknown>) => {
    expect(appState.roCrate).toBe(crate)
    expect(appState.dirty).toBe(true)
    appState.dirty = false
  })
  const recordKnownHash = jest.fn(async () => true)
  const service = new ArpRoCrateExportService(
    {} as never,
    { resolve: async () => ({ isDirectory: false, mtime: 123, size: 3 }), writeFile } as never,
    {} as never,
    { recordKnownHash } as never,
    appState as never,
    { write: persistCrate } as never,
    {} as never,
  )
  Object.assign(service, {
    getWorkspaceRoot: () => root,
    prepareSyncExport: async () => plan,
    appendExportLog,
    saveEntityIdMapping,
  })
  const repository = {
    id: 'arp', title: 'ARP', baseUrl: 'https://repo.example.org',
    apiKey: 'secret', providerId: 'arp',
  }
  const target = {
    pid, target: plan.target, repository: repository.baseUrl,
    mappingFile: plan.mappingFileName, crosswalkFile: 'crosswalk-id', syncType: 'update' as const,
  }
  return {
    service, repository, target, plan, remoteCrate,
    appendExportLog, saveEntityIdMapping, writeFile, recordKnownHash, appState, persistCrate,
  }
}

describe('ARP plugin sync completion', () => {
  it('keeps a mapped Unicode file in its local folder during complete sync', async () => {
    const f = fixture()
    const localDirectory = 'árvíztűrő tükörfúrógép'
    const localId = `${localDirectory}/testing.txt`
    const encodedDirectory = `${encodeURIComponent(localDirectory)}/`
    const remoteDirectory = 'arvizturo-tukorfurogep--8f78453bcd88'
    const aliasId = `${remoteDirectory}/testing.txt`
    const remoteId = f.plan.files[0].remoteId
    const localCrate = { '@graph': [
      { '@id': './', '@type': 'Dataset', name: 'Local', hasPart: [{ '@id': encodedDirectory }] },
      { '@id': encodedDirectory, '@type': 'Dataset', hasPart: [{ '@id': aliasId }] },
      { '@id': aliasId, '@type': 'File', name: 'testing.txt' },
    ] }
    const remoteCrate = { '@graph': [
      { '@id': './', '@type': 'Dataset', name: 'Remote', hasPart: [{ '@id': encodedDirectory }] },
      { '@id': encodedDirectory, '@type': 'Dataset', hasPart: [{ '@id': remoteId }] },
      { '@id': remoteId, '@type': 'File', name: 'testing.txt',
        directoryLabel: remoteDirectory, contentSize: '7' },
    ] }
    const mapping = { [localDirectory]: localDirectory, [aliasId]: remoteId }
    Object.assign(f.service, {
      prepareSyncExport: ArpRoCrateExportService.prototype.prepareSyncExport,
      readRoCrate: async () => localCrate,
      resolveExistingArpExportTarget: async () => ({
        pid: f.plan.pid, exportLogEntry: f.plan.exportLogEntry, mapping,
      }),
      mapExportCrate: async (crate: unknown) => crate,
      fileHashStoreService: {
        readFileHashes: async () => ({}),
        isFileRecordUnchanged: () => true,
      },
      fileService: {
        exists: async () => true,
        resolve: async () => ({ isDirectory: false, mtime: 123, size: 7 }),
      },
    })

    const plan = await f.service.prepareSyncExport(
      f.repository, remoteCrate, f.target, 'complete')
    expect(plan.files).toEqual([])
    expect(plan.metadataMapping[localId]).toBe(remoteId)
    expect(plan.metadataMapping[localDirectory]).toBe(encodedDirectory)
    expect(plan.metadataMapping[aliasId]).toBeUndefined()
    expect(plan.relocatedLocalIds[aliasId]).toBe(localId)

    await f.service.syncArpWithProvider(
      f.repository, f.target, 'complete', async input => input.phase === 'loadRemote'
        ? { remoteCrate }
        : { providerId: 'arp', pid: f.plan.pid, downloadedFiles: [] })

    expect(f.appState.roCrate['@graph']).toEqual(expect.arrayContaining([
      expect.objectContaining({ '@id': localDirectory, '@type': 'Dataset' }),
      expect.objectContaining({ '@id': localId, '@type': 'File',
        directoryLabel: localDirectory }),
    ]))
    expect(f.appState.roCrate['@graph']).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ '@id': `${remoteDirectory}/testing.txt` }),
    ]))
    expect(f.appState.roCrate['@graph']).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ '@id': encodedDirectory }),
    ]))
    expect(f.saveEntityIdMapping.mock.calls[
      f.saveEntityIdMapping.mock.calls.length - 1
    ][2][localId]).toBe(remoteId)
    expect(f.saveEntityIdMapping.mock.calls[
      f.saveEntityIdMapping.mock.calls.length - 1
    ][2][localDirectory]).toBe(encodedDirectory)
  })

  it('loads remotely through the provider, checkpoints files, and merges metadata', async () => {
    const f = fixture()
    const phases: string[] = []

    const result = await f.service.syncArpWithProvider(
      f.repository, f.target, 'remote-additions', async input => {
        phases.push(input.phase as string)
        if (input.phase === 'loadRemote') return { remoteCrate: f.remoteCrate }
        await f.service.handleProviderSyncCheckpoint({
          operationId: input.operationId as string,
          providerId: 'arp', stage: 'fileDownloaded', pid: f.plan.pid,
          file: f.plan.files[0],
        })
        const response: ArpProviderSyncResult = {
          providerId: 'arp', pid: f.plan.pid, downloadedFiles: f.plan.files,
        }
        return response
      })

    expect(phases).toEqual(['loadRemote', 'apply'])
    expect(f.recordKnownHash).toHaveBeenCalledWith(
      expect.anything(), 'new.txt', 123, 3, f.plan.files[0].md5)
    expect(f.appendExportLog.mock.calls.map(call => call[1].status))
      .toEqual(['cancelled', 'success'])
    expect(f.appendExportLog.mock.calls[1][1].crosswalkFile).toBe('crosswalk-id')
    expect(f.saveEntityIdMapping).toHaveBeenCalledTimes(2)
    expect(f.saveEntityIdMapping.mock.calls[
      f.saveEntityIdMapping.mock.calls.length - 1
    ][2]).toEqual(
      expect.objectContaining({ 'new.txt': f.plan.files[0].remoteId }))
    expect(f.writeFile).not.toHaveBeenCalled()
    expect(f.persistCrate).toHaveBeenCalledTimes(1)
    expect(f.persistCrate).toHaveBeenCalledWith(new URI('file:///workspace'), f.appState.roCrate)
    expect(f.appState.roCrate['@graph']).toEqual(expect.arrayContaining([
      expect.objectContaining({ '@id': 'new.txt', '@type': 'File' }),
    ]))
    expect(f.appState.dirty).toBe(false)
    expect(result).toEqual(expect.objectContaining({
      downloadedFileCount: 1, replacedFileCount: 0, mappingFileName: 'mapping.json',
    }))
  })

  it('leaves a cancelled recovery entry when the provider download fails', async () => {
    const f = fixture()

    await expect(f.service.syncArpWithProvider(
      f.repository, f.target, 'remote-additions', async input => {
        if (input.phase === 'loadRemote') return { remoteCrate: f.remoteCrate }
        throw new Error('Remote download failed')
      },
    )).rejects.toThrow('Remote download failed')

    expect(f.appendExportLog.mock.calls.map(call => call[1].status)).toEqual(['cancelled'])
    expect(f.persistCrate).not.toHaveBeenCalled()
    expect(f.appState.roCrate).toBe(f.plan.localCrate)
  })

  it('keeps synchronized metadata dirty in app-state if saving fails', async () => {
    const f = fixture()
    f.persistCrate.mockRejectedValueOnce(new Error('Disk unavailable'))

    await expect(f.service.syncArpWithProvider(
      f.repository, f.target, 'remote-additions', async input => {
        if (input.phase === 'loadRemote') return { remoteCrate: f.remoteCrate }
        return { providerId: 'arp', pid: f.plan.pid, downloadedFiles: f.plan.files }
      },
    )).rejects.toThrow('Disk unavailable')

    expect(f.appState.dirty).toBe(true)
    expect(f.appState.roCrate['@graph']).toEqual(expect.arrayContaining([
      expect.objectContaining({ '@id': 'new.txt' }),
    ]))
    expect(f.appendExportLog.mock.calls.map(call => call[1].status)).toEqual(['cancelled'])
    expect(f.writeFile).not.toHaveBeenCalled()
  })

  it('saves metadata and preview under the internal-save guard', async () => {
    const f = fixture()
    Object.assign(globalThis, { TextEncoder, TextDecoder })
    const { RoCratePersistenceService } = jest.requireActual(
      'save-ro-crate/lib/browser/ro-crate-persistence-service',
    )
    const persistence = new RoCratePersistenceService()
    let saving = false
    const markRoCrateSaved = jest.fn((crate) => {
      expect(saving).toBe(true)
      expect(f.appState.roCrate).toBe(crate)
      f.appState.dirty = false
    })
    Object.assign(f.appState, {
      beginRoCrateSave: () => { saving = true },
      endRoCrateSave: () => { saving = false },
      markRoCrateSaved,
    })
    const writes: string[] = []
    Object.assign(persistence, {
      appStateService: f.appState,
      fileService: {
        exists: async () => true,
        writeFile: async (uri: URI) => {
          expect(saving).toBe(true)
          expect(f.appState.roCrate['@graph']).toEqual(expect.arrayContaining([
            expect.objectContaining({ '@id': 'new.txt' }),
          ]))
          writes.push(uri.path.base)
        },
      },
      htmlGenerator: { generate: () => '<html>Synced crate</html>' },
      loadMaskService: { show: () => ({ update: jest.fn(), dispose: jest.fn() }) },
      remoteSaveCoordinator: { handles: () => false },
    })
    Object.assign(f.service, { roCratePersistenceService: persistence })

    await f.service.syncArpWithProvider(
      f.repository, f.target, 'remote-additions', async input => {
        if (input.phase === 'loadRemote') return { remoteCrate: f.remoteCrate }
        return { providerId: 'arp', pid: f.plan.pid, downloadedFiles: f.plan.files }
      },
    )

    expect(writes).toEqual(['ro-crate-metadata.json', 'ro-crate-preview.html'])
    expect(markRoCrateSaved).toHaveBeenCalledWith(f.appState.roCrate)
    expect(saving).toBe(false)
    expect(f.appState.dirty).toBe(false)
  })
})
