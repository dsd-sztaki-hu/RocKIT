const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const JSZip = require('jszip')
const { RohubCreateOperation } = require('../src/rohub-create-operation')

const uri = fsPath => ({ scheme: 'file', fsPath })
const RO = '11111111-1111-4111-8111-111111111111'
const JOB = '22222222-2222-4222-8222-222222222222'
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
  let uploadedZip
  let uploadedZipPath
  const remoteCrate = { '@graph': [
    { '@id': './', '@type': 'Dataset', name: 'Local title' },
    { '@id': 'data/', '@type': 'Dataset' },
    { '@id': 'empty/', '@type': 'Dataset' },
    { '@id': 'https://remote.example/result', '@type': 'File', name: 'result.txt' },
    { '@id': 'https://remote.example/top', '@type': 'File', name: 'top.txt' },
    { '@id': 'ro-crate-metadata.json', '@type': 'CreativeWork' },
  ] }
  const client = {
    whoAmI: jest.fn().mockResolvedValue({ username: 'ada', email: 'ada@example.org' }),
    listResearchObjects: jest.fn().mockResolvedValue([]),
    uploadCrate: jest.fn(async zipPath => {
      uploadedZipPath = zipPath
      uploadedZip = await JSZip.loadAsync(await fs.readFile(zipPath))
      return { identifier: JOB }
    }),
    getJob: jest.fn().mockResolvedValue({ identifier: JOB, status: 'SUCCESS', output: 'Task done successfully' }),
    getResearchObject: jest.fn().mockResolvedValue({ identifier: RO, title: 'Local title',
      shared_link: `https://w3id.org/ro-id/${RO}`, status: 'LIVE' }),
    downloadCrateMetadata: jest.fn().mockResolvedValue(remoteCrate),
  }
  const authentication = { accessToken: jest.fn().mockResolvedValue('fresh-token') }
  const operation = new RohubCreateOperation({ vscode, authentication, clientFactory: () => client,
    randomId: () => 'mapping', sleep: jest.fn().mockResolvedValue(undefined), maxJobPolls: 2, now: () => new Date('2026-11-18T12:00:00Z') })
  const readJson = async name => JSON.parse(await fs.readFile(path.join(root, '.rockit', name), 'utf8'))
  return { operation, client, authentication, readFile, readJson,
    zip: () => uploadedZip, zipPath: () => uploadedZipPath }
}

afterEach(async () => {
  if (root) await fs.rm(root, { recursive: true, force: true })
})

it('uploads one real ZIP and records successful import without creating an entity mapping', async () => {
  const f = await fixture()
  const progress = { report: jest.fn() }
  const result = await f.operation.execute({ repository }, progress)
  expect(f.client.uploadCrate).toHaveBeenCalledTimes(1)
  const zip = f.zip()
  expect(Object.keys(zip.files).sort()).toEqual(['data/', 'data/result.txt', 'empty/', 'ro-crate-metadata.json', 'top.txt'])
  expect(await zip.file('data/result.txt').async('string')).toBe('measurements')
  expect(JSON.parse(await zip.file('ro-crate-metadata.json').async('string'))['@graph'][0].name).toBe('Local title')
  await expect(f.readJson('mapping.json')).rejects.toMatchObject({ code: 'ENOENT' })
  const [entry] = await f.readJson('export-log.json')
  expect(entry).toMatchObject({ recordId: `rohub-import:${JOB}`, importJobId: JOB, repositoryId: 'account-a', status: 'success',
    datasetName: 'Local title', lastSuccessfulActionAt: '2026-11-18T12:00:00.000Z' })
  expect(await f.operation.listTargets({ repository })).toHaveLength(1)
  expect(await f.operation.listTargets({ repository: { ...repository, id: 'account-b' } })).toEqual([])
  expect(result).toMatchObject({ importJobId: JOB })
  expect(result.remoteId).toBeUndefined()
  expect(entry.pid).toBeUndefined()
  expect(entry.mappingFile).toBeUndefined()
  expect(f.client.getResearchObject).not.toHaveBeenCalled()
  expect(f.client.downloadCrateMetadata).not.toHaveBeenCalled()
  await expect(fs.stat(f.zipPath())).rejects.toMatchObject({ code: 'ENOENT' })
})

it('waits for server processing rather than reporting success at upload acceptance', async () => {
  const f = await fixture()
  f.client.getJob.mockResolvedValueOnce({ status: 'PENDING' })
  await f.operation.execute({ repository })
  expect(f.client.getJob).toHaveBeenCalledTimes(2)
  expect(f.operation.sleep).toHaveBeenCalledWith(2000)
  expect(f.client.getResearchObject).not.toHaveBeenCalled()
})

it('rewrites local file IDs in the packaged copy without changing the source crate', async () => {
  const f = await fixture()
  const metadataPath = path.join(root, 'ro-crate-metadata.json')
  const original = JSON.parse(await fs.readFile(metadataPath, 'utf8'))
  original['@graph'].find(entity => entity['@id'] === 'top.txt')['@id'] = 'https://original.example/file/1'
  original['@graph'].at(-1).name = 'top.txt'
  original['@graph'][0].hasPart = { '@id': 'https://original.example/file/1' }
  await fs.writeFile(metadataPath, JSON.stringify(original))
  await f.operation.execute({ repository })
  const packaged = JSON.parse(await f.zip().file('ro-crate-metadata.json').async('string'))
  expect(packaged['@graph'][0].hasPart).toEqual({ '@id': 'top.txt' })
  expect(JSON.parse(await fs.readFile(metadataPath, 'utf8'))).toEqual(original)
})

it('retains failed import job information and cleans up the ZIP', async () => {
  const f = await fixture()
  f.client.getJob.mockResolvedValue({ status: 'FAILURE', output: 'Invalid crate' })
  await expect(f.operation.execute({ repository })).rejects.toThrow('Invalid crate')
  const [entry] = await f.readJson('export-log.json')
  expect(entry).toMatchObject({ importJobId: JOB, status: 'failed' })
  expect(entry.pid).toBeUndefined()
  expect(f.client.getResearchObject).not.toHaveBeenCalled()
  await expect(fs.stat(f.zipPath())).rejects.toMatchObject({ code: 'ENOENT' })
})

it('keeps the job ID for follow-up when server processing has not finished', async () => {
  const f = await fixture()
  f.client.getJob.mockResolvedValue({ status: 'STARTED' })
  await expect(f.operation.execute({ repository })).rejects.toThrow('still running')
  expect((await f.readJson('export-log.json'))[0].importJobId).toBe(JOB)
  expect(f.client.uploadCrate).toHaveBeenCalledTimes(1)
  await expect(fs.stat(f.zipPath())).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each(['Task done successfully', undefined, { identifier: JOB }, { ro: RO }])('accepts successful jobs without resolving a Research Object ID (%s)', async output => {
  const f = await fixture()
  f.client.getJob.mockResolvedValue({ identifier: JOB, status: 'SUCCESS', output })
  await expect(f.operation.execute({ repository })).resolves.toMatchObject({ importJobId: JOB })
  expect(f.client.getResearchObject).not.toHaveBeenCalled()
  expect(f.client.downloadCrateMetadata).not.toHaveBeenCalled()
  expect((await f.readJson('export-log.json'))[0].status).toBe('success')
})

it('preserves server warnings without requiring a mapping', async () => {
  const f = await fixture()
  f.client.getJob.mockResolvedValue({ status: 'WARNING', output: 'Task done successfully', warnings: ['Imported with warnings'] })
  await f.operation.execute({ repository })
  expect((await f.readJson('export-log.json'))[0].importWarnings).toEqual(['Imported with warnings'])
})

it('does not upload when a local payload is missing', async () => {
  const f = await fixture()
  await fs.unlink(path.join(root, 'top.txt'))
  await expect(f.operation.execute({ repository })).rejects.toThrow()
  expect(f.client.uploadCrate).not.toHaveBeenCalled()
})

it('rejects path traversal before upload', async () => {
  const f = await fixture()
  await fs.writeFile(path.join(root, 'ro-crate-metadata.json'), JSON.stringify({ '@graph': [
    { '@id': '../outside.txt', '@type': 'File' },
  ] }))
  await expect(f.operation.execute({ repository })).rejects.toThrow('Invalid ROHub export path')
  expect(f.client.uploadCrate).not.toHaveBeenCalled()
})

it('preserves a malformed export log without making remote changes', async () => {
  const f = await fixture()
  await fs.mkdir(path.join(root, '.rockit'))
  await fs.writeFile(path.join(root, '.rockit', 'export-log.json'), '{broken')
  await expect(f.operation.execute({ repository })).rejects.toThrow()
  expect(f.client.uploadCrate).not.toHaveBeenCalled()
  expect(await fs.readFile(path.join(root, '.rockit', 'export-log.json'), 'utf8')).toBe('{broken')
})

const importedRO = (overrides = {}) => ({
  identifier: RO, title: 'Local title', owner: 'ada',
  created_on: '2026-11-18T12:00:10Z', shared_link: `https://w3id.org/ro-id/${RO}`, ...overrides,
})

it('discovers a unique new matching RO and records its public landing page', async () => {
  const f = await fixture()
  f.client.listResearchObjects.mockResolvedValueOnce([{ identifier: 'old-ro' }])
    .mockResolvedValueOnce([{ identifier: 'old-ro' }, importedRO()])
  const result = await f.operation.execute({ repository })
  expect(f.client.listResearchObjects).toHaveBeenCalledTimes(2)
  expect(f.client.whoAmI).toHaveBeenCalledWith('fresh-token', 3000)
  expect(result).toMatchObject({ remoteId: RO, landingPage: `https://w3id.org/ro-id/${RO}` })
  expect((await f.readJson('export-log.json'))[0]).toMatchObject({ pid: RO, target: result.landingPage, status: 'success' })
  expect((await f.operation.listTargets({ repository }))[0].target).toBe(result.landingPage)
  await expect(f.readJson('mapping.json')).rejects.toMatchObject({ code: 'ENOENT' })
})

it('retries briefly when the new RO is not immediately visible in search', async () => {
  const f = await fixture()
  f.client.listResearchObjects.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([importedRO()])
  const result = await f.operation.execute({ repository })
  expect(result.remoteId).toBe(RO)
  expect(f.operation.sleep).toHaveBeenCalledWith(750)
})

it.each([
  [[importedRO(), importedRO({ identifier: '33333333-3333-4333-8333-333333333333' })]],
  [[importedRO({ owner: 'someone-else' })]],
  [[importedRO({ title: 'Different title' })]],
  [[importedRO({ created_on: '2020-01-01T12:00:00Z' })]],
  [[importedRO({ created_on: 'invalid' })]],
])('uses the portal fallback instead of guessing from unsuitable candidates (%#)', async candidates => {
  const f = await fixture()
  f.client.listResearchObjects.mockResolvedValueOnce([]).mockResolvedValue(candidates)
  const result = await f.operation.execute({ repository })
  expect(result.remoteId).toBeUndefined()
  expect(result.landingPage).toBe('https://www.rohub.org/')
  expect((await f.readJson('export-log.json'))[0].status).toBe('success')
})

it('does not select a same-title RO that existed before the upload', async () => {
  const f = await fixture()
  f.client.listResearchObjects.mockResolvedValue([importedRO()])
  const result = await f.operation.execute({ repository })
  expect(result.remoteId).toBeUndefined()
  expect(result.landingPage).toBe('https://www.rohub.org/')
})

it.each(['before', 'after'])('keeps successful import status if discovery fails %s upload', async phase => {
  const f = await fixture()
  if (phase === 'before') f.client.listResearchObjects.mockRejectedValue(new Error('offline'))
  else f.client.listResearchObjects.mockResolvedValueOnce([]).mockRejectedValue(new Error('offline'))
  const result = await f.operation.execute({ repository })
  expect(result.landingPage).toBe('https://www.rohub.org/')
  expect((await f.readJson('export-log.json'))[0].status).toBe('success')
})

it('replaces legacy import-job API links with the public portal when listing history', async () => {
  const f = await fixture()
  await f.operation.execute({ repository })
  const records = await f.readJson('export-log.json')
  records[0].target = `https://api.rohub.org/api/jobs/${JOB}/`
  await fs.writeFile(path.join(root, '.rockit', 'export-log.json'), JSON.stringify(records))
  const [target] = await f.operation.listTargets({ repository })
  expect(target.pid).toBe('')
  expect(target.target).toBe('https://www.rohub.org/')
})
