const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { RohubCreateOperation, DUMMY_METADATA } = require('../src/rohub-create-operation')

const uri = fsPath => ({ scheme: 'file', fsPath })
const repository = { id: 'account-a', baseUrl: 'https://api.rohub.org', providerId: 'rohub' }
let root

async function fixture() {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'rohub-export-'))
  await fs.mkdir(path.join(root, 'data'))
  await fs.writeFile(path.join(root, 'data', 'result.txt'), 'measurements')
  await fs.writeFile(path.join(root, 'top.txt'), 'notes')
  const crate = { '@graph': [
    { '@id': './', '@type': 'Dataset', name: 'Local title' },
    { '@id': 'data/', '@type': 'Dataset' },
    { '@id': 'empty/', '@type': 'Dataset' },
    { '@id': 'data/result.txt', '@type': ['File', 'CreativeWork'] },
    { '@id': 'top.txt', '@type': 'File' },
  ] }
  await fs.writeFile(path.join(root, 'ro-crate-metadata.json'), JSON.stringify(crate))
  const readFile = jest.fn(u => fs.readFile(u.fsPath))
  const vscode = {
    FileType: { Directory: 2 },
    Uri: { joinPath: (base, ...parts) => uri(path.join(base.fsPath, ...parts)) },
    workspace: { workspaceFolders: [{ uri: uri(root) }], fs: {
      readFile,
      writeFile: (u, data) => fs.writeFile(u.fsPath, data),
      createDirectory: u => fs.mkdir(u.fsPath, { recursive: true }),
      stat: async u => ({ type: (await fs.stat(u.fsPath)).isDirectory() ? 2 : 1 }),
    } },
  }
  const client = {
    createResearchObject: jest.fn().mockResolvedValue({
      identifier: 'ro-id', shared_link: 'https://w3id.org/ro-id/ro-id', status: 'LIVE',
    }),
    createFolder: jest.fn(async (_ro, name) => ({ identifier: `folder-${name}` })),
    uploadResource: jest.fn(async (_ro, file) => ({ identifier: `resource-${file.filename}` })),
  }
  const authentication = { accessToken: jest.fn().mockResolvedValue('fresh-token') }
  const operation = new RohubCreateOperation({ vscode, authentication, clientFactory: () => client,
    randomId: () => 'mapping', now: () => new Date('2026-11-18T12:00:00Z') })
  const readJson = async name => JSON.parse(await fs.readFile(path.join(root, '.rockit', name), 'utf8'))
  return { operation, client, authentication, readFile, readJson }
}

afterEach(async () => {
  if (root) await fs.rm(root, { recursive: true, force: true })
})

it('creates static private metadata, uploads files individually and lists the persisted export', async () => {
  const f = await fixture()
  const progress = { report: jest.fn() }
  const result = await f.operation.execute({ repository, crosswalkId: 'ignored' }, progress)
  expect(f.client.createResearchObject).toHaveBeenCalledWith(DUMMY_METADATA, 'fresh-token')
  expect(DUMMY_METADATA.access_mode).toBe('PRIVATE')
  expect(f.client.uploadResource.mock.calls.map(call => call[1].filename))
    .toEqual(['result.txt', 'top.txt', 'ro-crate-metadata.json'])
  expect(f.client.uploadResource.mock.calls[0]).toEqual(['ro-id', {
    filePath: path.join(root, 'data', 'result.txt'), filename: 'result.txt', folderId: 'folder-data',
  }, 'fresh-token'])
  expect(await f.readJson('mapping.json')).toEqual({
    './': 'ro-id', 'data/': 'folder-data', 'empty/': 'folder-empty',
    'data/result.txt': 'resource-result.txt', 'top.txt': 'resource-top.txt',
    'ro-crate-metadata.json': 'resource-ro-crate-metadata.json',
  })
  const [entry] = await f.readJson('export-log.json')
  expect(entry).toMatchObject({ repositoryId: 'account-a', pid: 'ro-id', mappingFile: 'mapping.json',
    syncType: 'create', status: 'success', lastSuccessfulActionAt: '2026-11-18T12:00:00.000Z' })
  expect(entry.crosswalkFile).toBeUndefined()
  expect(await f.operation.listTargets({ repository })).toHaveLength(1)
  expect(await f.operation.listTargets({ repository: { ...repository, id: 'account-b' } })).toEqual([])
  expect(result).toMatchObject({ uploadedFileCount: 3, landingPage: entry.target })
  // Payloads are passed as disk paths; only the small metadata/log JSON is read into memory.
  expect(f.readFile.mock.calls.every(([u]) => !u.fsPath.endsWith('result.txt') && !u.fsPath.endsWith('top.txt'))).toBe(true)
  expect(progress.report).toHaveBeenLastCalledWith(expect.objectContaining({ completedSteps: 3, totalSteps: 3 }))
})

it('retains successful mappings and a failed export record after a later upload fails', async () => {
  const f = await fixture()
  f.client.uploadResource.mockResolvedValueOnce({ identifier: 'first-resource' })
    .mockRejectedValueOnce(new Error('Upload refused'))
  await expect(f.operation.execute({ repository })).rejects.toThrow('Upload refused')
  expect(await f.readJson('mapping.json')).toMatchObject({ 'data/result.txt': 'first-resource' })
  const [entry] = await f.readJson('export-log.json')
  expect(entry).toMatchObject({ pid: 'ro-id', status: 'failed', errorMessage: 'Upload refused' })
  expect(entry.lastSuccessfulActionAt).toBeUndefined()
  expect(f.client.uploadResource).toHaveBeenCalledTimes(2)
})

it('does not create a remote object if a local payload is missing', async () => {
  const f = await fixture()
  await fs.unlink(path.join(root, 'top.txt'))
  await expect(f.operation.execute({ repository })).rejects.toThrow()
  expect(f.client.createResearchObject).not.toHaveBeenCalled()
})

it('rejects path traversal before creating a remote object', async () => {
  const f = await fixture()
  await fs.writeFile(path.join(root, 'ro-crate-metadata.json'), JSON.stringify({ '@graph': [
    { '@id': '../outside.txt', '@type': 'File' },
  ] }))
  await expect(f.operation.execute({ repository })).rejects.toThrow('Invalid ROHub export path')
  expect(f.client.createResearchObject).not.toHaveBeenCalled()
})

it('preserves a malformed export log without making remote changes', async () => {
  const f = await fixture()
  await fs.mkdir(path.join(root, '.rockit'))
  await fs.writeFile(path.join(root, '.rockit', 'export-log.json'), '{broken')
  await expect(f.operation.execute({ repository })).rejects.toThrow()
  expect(f.client.createResearchObject).not.toHaveBeenCalled()
  expect(await fs.readFile(path.join(root, '.rockit', 'export-log.json'), 'utf8')).toBe('{broken')
})

it('does not report success if an uploaded resource has no identifier', async () => {
  const f = await fixture()
  f.client.uploadResource.mockResolvedValueOnce({})
  await expect(f.operation.execute({ repository })).rejects.toThrow('did not return an identifier')
  expect((await f.readJson('export-log.json'))[0].status).toBe('failed')
})
