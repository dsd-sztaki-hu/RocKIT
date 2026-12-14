/** @jest-environment jsdom */

import 'reflect-metadata'
import { webcrypto } from 'crypto'
import URI from '@theia/core/lib/common/uri'
import { localMetadataRevision } from '../src/browser/local-metadata-revision'
import { DesktopDriveMergeContribution } from '../src/electron-browser/desktop-drive-merge-contribution'

const root = new URI('file:///Drive/Dataset')
const metadataUri = root.resolve('ro-crate-metadata.json')
const base = { '@graph': [{ '@id': './', name: 'Original', description: 'Original' }] }
const local = { '@graph': [{ '@id': './', name: 'Local', description: 'Original' }] }
const remote = { '@graph': [{ '@id': './', name: 'Original', description: 'Drive' }] }

function setup() {
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto })
  const service = new DesktopDriveMergeContribution() as any
  let handler: (uri: URI, crate: Record<string, unknown>) => Promise<boolean>
  let changed: (review: any) => void
  let disk = JSON.stringify(remote)
  service.driveFolders = { isGoogleDriveWorkspace: jest.fn().mockResolvedValue(true) }
  service.workspaces = { tryGetRoots: () => [{ resource: root }] }
  service.appState = {
    roCrate: local,
    getRoCrateSnapshotJson: () => JSON.stringify(base),
  }
  service.loader = { registerExternalMetadataHandler: jest.fn((callback) => {
    handler = callback
    return { dispose: jest.fn() }
  }) }
  service.files = { readFile: jest.fn(async () => ({
    value: { toString: () => disk }, mtime: 12, etag: 'etag-12',
  })) }
  service.reviews = {
    current: undefined,
    showReview: jest.fn().mockResolvedValue(undefined),
    onDidChange: jest.fn((callback) => {
      changed = callback
      return { dispose: jest.fn() }
    }),
  }
  service.commands = { executeCommand: jest.fn(async () => []) }
  service.quickInput = { pick: jest.fn(async () => []) }
  service.merge = { preview: jest.fn(async () => ({
    status: 'merged',
    revision: await localMetadataRevision(disk),
    metadataJson: JSON.stringify({ '@graph': [{
      '@id': './', name: 'Local', description: 'Drive',
    }] }),
    changes: [{ path: '/@graph[@id="./"]/description', source: 'remote' }],
    localChangeCount: 1,
    remoteChangeCount: 1,
  })) }
  service.onStart()
  return {
    service,
    review: () => handler(metadataUri, JSON.parse(disk)),
    changed: (state: any) => changed(state),
    setDisk: (crate: unknown) => { disk = JSON.stringify(crate) },
  }
}

describe('Electron mounted Drive merge', () => {
  test('allows a save against the loaded file and creation in an empty Drive folder', async () => {
    const { service, setDisk } = setup()
    setDisk(base)
    await expect(service.prepareWrite(metadataUri)).resolves.toEqual({
      options: { mtime: 12, etag: 'etag-12' },
    })

    service.appState.getRoCrateSnapshotJson = () => undefined
    service.files.readFile.mockRejectedValueOnce(new Error('File not found'))
    service.files.exists = jest.fn().mockResolvedValue(false)
    await expect(service.prepareWrite(metadataUri)).resolves.toEqual({ options: {} })
  })

  test('routes a file change into shared review and blocks Save until applied', async () => {
    const { service, review, changed } = setup()
    await expect(review()).resolves.toBe(true)
    expect(service.reviews.showReview).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'google-drive-desktop',
      workspaceUri: root.toString(),
      metadataUri: metadataUri.toString(),
    }))
    await expect(service.prepareWrite(metadataUri)).rejects.toThrow('changed in the Google Drive folder')

    const request = service.reviews.showReview.mock.calls[0][0]
    changed({ ...request, phase: 'applied' })
    await expect(service.prepareWrite(metadataUri)).resolves.toEqual({
      options: { mtime: 12, etag: 'etag-12' },
    })
  })

  test('lets the user choose newly synced files before writing the combined crate', async () => {
    const { service, setDisk } = setup()
    setDisk(base)
    const file = { path: 'data/new.csv', isDirectory: false, uri: 'file:///Drive/Dataset/data/new.csv' }
    service.commands.executeCommand.mockImplementation(async (command: string) => {
      if (command === 'navigator.scanUnrepresentedWorkspaceFiles') return [file]
      service.appState.roCrate = { '@graph': [
        ...local['@graph'], { '@id': 'data/new.csv', '@type': 'File' },
      ] }
      return { updatedMetadata: true }
    })
    service.quickInput.pick.mockResolvedValue([{ label: file.path, file }])

    const preparation = await service.prepareWrite(metadataUri)

    expect(service.quickInput.pick).toHaveBeenCalledWith(
      [expect.objectContaining({ label: 'data/new.csv' })],
      expect.objectContaining({ canPickMany: true }),
    )
    expect(service.commands.executeCommand).toHaveBeenCalledWith(
      'navigator.includeWorkspaceFilesForSave', [file],
    )
    expect(preparation?.crate?.['@graph']).toContainEqual(
      expect.objectContaining({ '@id': 'data/new.csv' }),
    )
  })

  test('does not save when the mounted folder file scan is unavailable', async () => {
    const { service, setDisk } = setup()
    setDisk(base)
    service.commands.executeCommand.mockResolvedValue(undefined)

    await expect(service.prepareWrite(metadataUri)).rejects.toThrow(
      'Could not check the Google Drive folder for new files',
    )
  })

  test('rechecks metadata after the user reviews new files', async () => {
    const { service, setDisk } = setup()
    setDisk(base)
    service.commands.executeCommand.mockResolvedValue([
      { path: 'new.csv', isDirectory: false, uri: 'file:///Drive/Dataset/new.csv' },
    ])
    service.quickInput.pick.mockImplementation(async () => {
      setDisk(remote)
      return []
    })

    await expect(service.prepareWrite(metadataUri)).rejects.toThrow(
      'changed while reviewing new files',
    )
    expect(service.reviews.showReview).toHaveBeenCalled()
  })

  test('uses the last reviewed Drive content as the base for a second update', async () => {
    const { service, review, changed, setDisk } = setup()
    await review()
    changed({ ...service.reviews.showReview.mock.calls[0][0], phase: 'applied' })
    setDisk({ '@graph': [{ '@id': './', name: 'Original', description: 'Newer Drive' }] })

    await review()

    const secondBase = service.merge.preview.mock.calls[1][2] as Uint8Array
    expect(JSON.parse(new TextDecoder().decode(secondBase))).toEqual(remote)
  })

  test('rejects a different file after a local write', async () => {
    const { service } = setup()
    await expect(service.completeWrite(metadataUri, local)).rejects.toThrow(
      'changed in the Google Drive folder during Save',
    )
  })
})
