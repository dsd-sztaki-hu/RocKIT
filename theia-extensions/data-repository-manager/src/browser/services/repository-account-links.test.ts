// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import 'reflect-metadata'
import URI from '@theia/core/lib/common/uri'
import { ArpRoCrateExportService } from './arp-ro-crate-export-service'
import { NativeDataverseExportService } from './native-dataverse-export-service'
import { DataRepositoryExportDeleteService } from './data-repository-export-delete-service'
import { DataRepositoryExportRecordService } from './data-repository-export-record-service'
import { appendExportLogEvent, normalizeExportLogEntries } from './export-log'

jest.mock('@theia/workspace/lib/browser', () => ({ WorkspaceService: class WorkspaceService {} }))
jest.mock('app-state/lib/browser/state/app-state-service', () => ({ AppStateService: class AppStateService {} }))
jest.mock('save-ro-crate/lib/browser/ro-crate-persistence-service', () => ({
  RoCratePersistenceService: class RoCratePersistenceService {},
}))

const repository = { id: 'a', title: 'Account A', baseUrl: 'https://repo.example', apiKey: 'a' }
const other = { ...repository, id: 'b', title: 'Account B', apiKey: 'b' }
const target = {
  pid: 'hdl:21.1/example', target: 'https://hdl.handle.net/21.1/example',
  repository: repository.baseUrl, mappingFile: 'mapping.json', syncType: 'update' as const,
  lastSuccessfulActionAt: '2026-11-18T12:00:00Z',
}

describe.each([ArpRoCrateExportService, NativeDataverseExportService])('%p repository accounts', Service => {
  function service(entries: object[]) {
    return Object.assign(Object.create(Service.prototype), {
      getWorkspaceRoot: () => new URI('file:///workspace'),
      tryReadCurrentRootDatasetName: async () => 'Example',
      readExportLogEntries: async () => normalizeExportLogEntries(entries),
    })
  }

  it('lists a saved link only beneath its configured account, even after its URL changes', async () => {
    const instance = service([{ ...target, repositoryId: 'a' }])
    expect((await instance.listExportTargets([repository, other])).b).toEqual([])
    const result = await instance.listExportTargets([
      { ...repository, baseUrl: 'https://renamed.example' }, other,
    ])
    expect(result.a).toHaveLength(1)
    expect(result.a[0].repositoryId).toBe('a')
    expect(result.b).toEqual([])
  })

  it('displays legacy links under every matching account as older versions did', async () => {
    const instance = service([target])
    expect((await instance.listExportTargets([repository])).a).toHaveLength(1)
    const result = await instance.listExportTargets([repository, other, {
      ...repository, id: 'unrelated', baseUrl: 'https://other.example',
    }])
    expect(result.a).toHaveLength(1)
    expect(result.b).toHaveLength(1)
    expect(result.unrelated).toEqual([])
  })
})

describe.each([
  { appendExportLogEvent, normalizeExportLogEntries },
  require('../../../../../repository-plugins/arp-repository-provider/src/export-log'),
  require('../../../../../repository-plugins/zenodo-repository-provider/src/export-log'),
])('export log account identity (%#)', normalizer => {
  it('keeps accounts independent even for the same URL and mapping name', () => {
    const entries = normalizer.normalizeExportLogEntries([
      { ...target, repositoryId: 'a' }, { ...target, repositoryId: 'b' },
    ])
    expect(entries).toHaveLength(2)
  })

  it('replaces an unassigned legacy mapping when explicitly linked to an account', () => {
    const entries = normalizer.appendExportLogEvent([{ ...target, collectionId: 'keep' }], { ...target, repositoryId: 'b' })
    expect(entries).toHaveLength(1)
    expect(entries[0].repositoryId).toBe('b')
    expect(entries[0].collectionId).toBe('keep')
  })
})

it('edits and unlinks only the chosen account and preserves any still-shared mapping', async () => {
  let records = [{ ...target, repositoryId: 'a' }, { ...target, repositoryId: 'b' }]
  const deleteFile = jest.fn()
  const fileService = {
    exists: async () => true,
    readFile: async () => ({ value: { toString: () => JSON.stringify(records) } }),
    writeFile: async (_uri: unknown, buffer: { toString(): string }) => { records = JSON.parse(buffer.toString()) },
    delete: deleteFile,
  }
  const workspace = { tryGetRoots: () => [{ resource: new URI('file:///workspace') }] }
  const chosen = { ...target, repositoryId: 'b' }
  const editor = new DataRepositoryExportRecordService(fileService as never, workspace as never)
  await editor.changeCrosswalk(chosen, 'chosen-crosswalk')
  expect((await editor.readExport(chosen)).crosswalkFile).toBe('chosen-crosswalk')
  expect((await editor.readExport({ ...target, repositoryId: 'a' })).crosswalkFile).toBeUndefined()
  const deleter = new DataRepositoryExportDeleteService(fileService as never, workspace as never)
  await deleter.unlinkExport(chosen)
  expect(records).toHaveLength(1)
  expect(records[0].repositoryId).toBe('a')
  expect(deleteFile).not.toHaveBeenCalled()
})
