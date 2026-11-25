const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { RohubSyncOperation } = require('../src/rohub-sync-operation')

const RO = '11111111-1111-4111-8111-111111111111'
const repository = { id: 'account-a', baseUrl: 'https://api.rohub.org' }
let root

async function fixture(resources) {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'rohub-sync-test-'))
  await fs.mkdir(path.join(root, '.rockit'))
  await fs.writeFile(path.join(root, '.rockit', 'export-log.json'), JSON.stringify([{
    recordId: 'record-a', pid: RO, target: `https://w3id.org/ro-id/${RO}`,
    repository: 'https://api.rohub.org', repositoryId: 'account-a',
    status: 'success', syncType: 'create', lastSuccessfulActionAt: '2026-11-24T00:00:00Z',
  }]))
  const uri = fsPath => ({ scheme: 'file', fsPath })
  const vscode = { Uri: { joinPath: (base, ...parts) => uri(path.join(base.fsPath, ...parts)) },
    workspace: { workspaceFolders: [{ uri: uri(root) }], fs: {
      readFile: u => fs.readFile(u.fsPath), stat: u => fs.stat(u.fsPath),
    } } }
  const client = {
    getResearchObject: jest.fn().mockResolvedValue({ title: 'Remote title', description: 'Remote description', research_areas: ['Physics'] }),
    getKeywords: jest.fn().mockResolvedValue({ results: [{ value: 'remote keyword' }] }),
    downloadCrateMetadata: jest.fn().mockResolvedValue({
      '@context': { '@vocab': 'https://schema.org/' },
      '@graph': [
        { '@id': './', '@type': 'Dataset', name: 'Remote title', description: 'Remote description',
          author: { '@id': '#ada' }, keywords: ['remote keyword'] },
        { '@id': '#ada', '@type': 'Person', name: 'Ada' },
      ],
    }),
    getLicense: jest.fn().mockResolvedValue({ url: 'https://example.org/license' }),
    listResources: jest.fn().mockResolvedValue(resources),
    downloadResource: jest.fn(async (_url, destination) => {
      await fs.writeFile(destination, 'remote bytes')
      return 'a'.repeat(64)
    }),
  }
  const operation = new RohubSyncOperation({ vscode, clientFactory: () => client,
    authentication: { accessToken: async () => 'token' } })
  return { operation, client }
}

afterEach(async () => { if (root) await fs.rm(root, { recursive: true, force: true }) })

it('downloads remote files and returns native metadata for application-side reverse mapping', async () => {
  const f = await fixture([
    { path: 'data/result.txt', identifier: 'res-1', download_url: 'https://api.rohub.org/file/1', title: 'Remote result' },
    { path: 'ro-crate-metadata.json', identifier: 'generated' },
  ])
  const progress = { report: jest.fn() }
  const result = await f.operation.execute({ repository, exportTarget: { recordId: 'record-a', pid: RO }, syncMode: 'complete' }, progress)
  expect(await fs.readFile(path.join(root, 'data', 'result.txt'), 'utf8')).toBe('remote bytes')
  expect(result).toMatchObject({ remoteId: RO, downloadedFileCount: 1,
    nativeMetadata: { title: 'Remote title', keywords: ['remote keyword'] },
    rohubFileState: { files: { 'data/result.txt': { sha256: 'a'.repeat(64) } } } })
  expect(result.nativeMetadata).not.toHaveProperty('authors')
  expect(progress.report).toHaveBeenCalledWith(expect.objectContaining({ completedSteps: 3, totalSteps: 3 }))
  expect(f.client.downloadResource).toHaveBeenCalledTimes(1)
  expect(f.client.downloadCrateMetadata).toHaveBeenCalledWith(RO, 'token')
  expect(result).not.toHaveProperty('remoteCrate')
})

it('keeps existing local bytes in remote-additions mode', async () => {
  const f = await fixture([{ path: 'data/result.txt', identifier: 'res-1', download_url: 'https://api.rohub.org/file/1' }])
  await fs.mkdir(path.join(root, 'data'))
  await fs.writeFile(path.join(root, 'data', 'result.txt'), 'local change')
  const result = await f.operation.execute({ repository, exportTarget: { recordId: 'record-a', pid: RO }, syncMode: 'remote-additions' })
  expect(await fs.readFile(path.join(root, 'data', 'result.txt'), 'utf8')).toBe('local change')
  expect(result).toMatchObject({ downloadedFileCount: 0, replacedFileCount: 0, keptLocalFileCount: 1 })
  expect(result.rohubFileState.files).not.toHaveProperty('data/result.txt')
  expect(f.client.downloadResource).not.toHaveBeenCalled()
})

it('replaces existing local bytes in complete mode', async () => {
  const f = await fixture([{ path: 'data/result.txt', identifier: 'res-1', download_url: 'https://api.rohub.org/file/1' }])
  await fs.mkdir(path.join(root, 'data'))
  await fs.writeFile(path.join(root, 'data', 'result.txt'), 'local change')
  const result = await f.operation.execute({ repository, exportTarget: { recordId: 'record-a', pid: RO }, syncMode: 'complete' })
  expect(await fs.readFile(path.join(root, 'data', 'result.txt'), 'utf8')).toBe('remote bytes')
  expect(result).toMatchObject({ downloadedFileCount: 0, replacedFileCount: 1, keptLocalFileCount: 0 })
})

it('rejects unsafe paths before downloading or changing local files', async () => {
  const f = await fixture([{ path: '.rockit/export-log.json', identifier: 'res-1', download_url: 'https://example.org/file' }])
  await expect(f.operation.execute({ repository, exportTarget: { recordId: 'record-a', pid: RO } })).rejects.toThrow('unsafe resource path')
  expect(f.client.downloadResource).not.toHaveBeenCalled()
})

it('rejects symlink traversal before downloading', async () => {
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'rohub-sync-outside-'))
  try {
    const f = await fixture([{ path: 'linked/file.txt', identifier: 'res-1', download_url: 'https://example.org/file' }])
    await fs.symlink(outside, path.join(root, 'linked'), 'junction')
    await expect(f.operation.execute({ repository, exportTarget: { recordId: 'record-a', pid: RO } })).rejects.toThrow('symbolic link')
    expect(f.client.downloadResource).not.toHaveBeenCalled()
  } finally { await fs.rm(outside, { recursive: true, force: true }) }
})
