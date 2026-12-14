import 'reflect-metadata'

jest.mock('@theia/core/lib/browser', () => ({
  CommonCommands: { SAVE_ALL: { id: 'save-all' } },
  CommonMenus: { EDIT: [] },
}))
jest.mock('@theia/core/lib/common', () => ({
  CommandService: class CommandService {},
  MessageService: class MessageService {},
  nls: {
    localize: (_key: string, value: string, ...args: unknown[]) =>
      value.replace(/\{(\d+)\}/g, (_match, index) => String(args[Number(index)])),
  },
}))
jest.mock('@theia/filesystem/lib/browser/file-service', () => ({
  FileService: class FileService {},
}))
jest.mock('@theia/workspace/lib/browser', () => ({
  WorkspaceService: class WorkspaceService {},
}))
jest.mock('app-state/lib/browser/state/app-state-service', () => ({
  AppStateService: class AppStateService {},
}))
jest.mock('app-state/lib/browser/state/ro-crate-history-service', () => ({
  RoCrateHistoryService: class RoCrateHistoryService {},
}))
jest.mock('rockit-common/lib/browser', () => ({
  writeUtf8TextFile: jest.fn().mockResolvedValue(undefined),
}))

import { URI } from '@theia/core/lib/common/uri'
import { writeUtf8TextFile } from 'rockit-common/lib/browser'
import { RemoteRoCrateConversionCommandContribution } from '../src/browser/remote-ro-crate-conversion-contribution'

const writeFile = writeUtf8TextFile as jest.Mock

function createConverter(crate: Record<string, unknown>): any {
  const converter = new RemoteRoCrateConversionCommandContribution() as any
  converter.workspaceService = {
    roots: Promise.resolve([{ resource: new URI('file:///workspace/') }]),
  }
  converter.fileService = {
    exists: jest.fn().mockResolvedValue(true),
    readFile: jest.fn().mockResolvedValue({ value: { toString: () => JSON.stringify(crate) } }),
  }
  converter.commandService = { executeCommand: jest.fn().mockResolvedValue(undefined) }
  converter.messageService = { info: jest.fn(), error: jest.fn() }
  converter.appStateService = {
    beginRoCrateSave: jest.fn(),
    markRoCrateSaved: jest.fn(),
    endRoCrateSave: jest.fn(),
  }
  converter.roCrateHistoryService = { applyRoCrateChange: jest.fn() }
  return converter
}

beforeEach(() => writeFile.mockClear())

it('localizes non-ARP file and dataset IDs and preserves already-local IDs', async () => {
  const remoteFile = 'https://example.org/files/42'
  const remoteDataset = 'urn:example:dataset:42'
  const converter = createConverter({ '@graph': [
    { '@id': 'ro-crate-metadata.json', '@type': 'CreativeWork', about: { '@id': './' } },
    { '@id': './', '@type': 'Dataset', hasPart: [
      { '@id': remoteFile }, { '@id': remoteDataset }, { '@id': 'existing/keep.txt' },
    ] },
    { '@id': remoteFile, '@type': 'File', name: 'data.txt' },
    { '@id': remoteDataset, '@type': ['Dataset', 'Thing'], name: 'images' },
    { '@id': 'existing/keep.txt', '@type': 'File', name: 'keep.txt' },
    { '@id': 'https://example.org/person/42', '@type': 'Person', name: 'Alice' },
  ] })

  await expect(converter.convertInWorkspaceRoot()).resolves.toBe(true)
  expect(writeFile).toHaveBeenCalledTimes(1)
  const graph = JSON.parse(writeFile.mock.calls[0][2])['@graph']
  expect(graph[1].hasPart).toEqual([
    { '@id': 'data.txt' }, { '@id': 'images' }, { '@id': 'existing/keep.txt' },
  ])
  expect(graph.slice(2).map((entry: { '@id': string }) => entry['@id'])).toEqual([
    'data.txt', 'images', 'existing/keep.txt', 'https://example.org/person/42',
  ])
  expect(converter.messageService.info).toHaveBeenCalledWith(
    'Converted 2 entities and updated references.',
  )
})

it('does not rewrite a crate whose file and dataset IDs are already local', async () => {
  const converter = createConverter({ '@graph': [
    { '@id': './', '@type': 'Dataset' },
    { '@id': 'data/file.txt', '@type': 'File', name: 'file.txt' },
    { '@id': 'data/', '@type': 'Dataset', name: 'data' },
  ] })

  await expect(converter.convertInWorkspaceRoot()).resolves.toBe(false)
  expect(writeFile).not.toHaveBeenCalled()
})

it('retains the ARP file mapping when converting an ARP crate', async () => {
  const remoteFile = 'https://w3id.org/arp/ro-id/hdl:example/file/42'
  const converter = createConverter({ '@graph': [
    { '@id': './', '@type': 'Dataset', '@arpPid': 'hdl:example' },
    { '@id': remoteFile, '@type': 'File', name: 'data.txt' },
  ] })
  converter.persistExportState = jest.fn().mockResolvedValue('mapping.json')

  await expect(converter.convertInWorkspaceRoot()).resolves.toBe(true)
  expect(converter.persistExportState).toHaveBeenCalledWith(
    expect.any(URI), expect.any(Object), 'hdl:example', { 'data.txt': remoteFile },
  )
  expect(converter.messageService.info).toHaveBeenCalledWith(
    'Converted 1 entities and updated references. Stored 1 ARP file mapping(s) in .rockit/mapping.json.',
  )
})
