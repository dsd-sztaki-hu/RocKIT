const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const JSZip = require('jszip')
const { RohubCreateOperation } = require('../src/rohub-create-operation')
const { RohubApiError } = require('../src/rohub-client')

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
  const crate = { '@context': { '@vocab': 'https://schema.org/' }, '@graph': [
    { '@id': './', '@type': 'Dataset', name: 'Local title', description: 'A meaningful description' },
    { '@id': 'data/', '@type': 'Dataset' },
    { '@id': 'empty/', '@type': 'Dataset' },
    { '@id': 'data/result.txt', '@type': ['File', 'CreativeWork'] },
    { '@id': 'top.txt', '@type': 'File' },
  ] }
  await fs.writeFile(path.join(root, 'ro-crate-metadata.json'), JSON.stringify(crate))
  const readFile = jest.fn(u => fs.readFile(u.fsPath))
  const vscode = {
    FileType: { Directory: 2 },
    commands: { executeCommand: jest.fn().mockResolvedValue({ title: 'Local title', description: 'A meaningful description', researchAreas: ['Engineering'], accessMode: 'PRIVATE' }) },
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
    listResearchObjects: jest.fn().mockResolvedValueOnce([]).mockResolvedValue([importedRO()]),
    listResearchAreas: jest.fn().mockResolvedValue([{ name: 'Engineering' }]),
    updateResearchObject: jest.fn().mockResolvedValue({}),
    searchUsers: jest.fn(),
    uploadCrate: jest.fn(async zipPath => {
      uploadedZipPath = zipPath
      uploadedZip = await JSZip.loadAsync(await fs.readFile(zipPath))
      return { identifier: JOB }
    }),
    getJob: jest.fn().mockResolvedValue({ identifier: JOB, status: 'SUCCESS', output: 'Task done successfully' }),
    getResearchObject: jest.fn().mockResolvedValue({ identifier: RO, title: 'Local title',
      shared_link: `https://w3id.org/ro-id/${RO}`, status: 'LIVE', description: 'A meaningful description', research_areas: ['Engineering'], access_mode: 'PRIVATE' }),
    downloadCrateMetadata: jest.fn().mockResolvedValue(remoteCrate),
    addAnnotation: jest.fn().mockResolvedValue({ identifier: 'annotation-id' }),
    listAnnotations: jest.fn().mockResolvedValue([{ identifier: 'annotation-id' }]),
  }
  const authentication = { accessToken: jest.fn().mockResolvedValue('fresh-token') }
  const operation = new RohubCreateOperation({ vscode, authentication, clientFactory: () => client,
    randomId: () => 'mapping', sleep: jest.fn().mockResolvedValue(undefined), maxJobPolls: 2, now: () => new Date('2026-11-18T12:00:00Z') })
  const execute = operation.execute.bind(operation)
  operation.execute = async (input, progress) => execute({
    accessMode: 'PRIVATE', researchAreas: ['Engineering'], ...input,
    annotationBody: input.annotationBody || JSON.parse(await fs.readFile(path.join(root, 'ro-crate-metadata.json'), 'utf8')),
  }, progress)
  const readJson = async name => JSON.parse(await fs.readFile(path.join(root, '.rockit', name), 'utf8'))
  return { operation, client, authentication, vscode, readFile, readJson,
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
  expect(result.remoteId).toBe(RO)
  expect(entry.pid).toBe(RO)
  expect(entry.mappingFile).toBeUndefined()
  expect(f.client.addAnnotation).not.toHaveBeenCalled()
  await expect(fs.stat(f.zipPath())).rejects.toMatchObject({ code: 'ENOENT' })
})

it('packages the prepared crosswalk graph and records its identifier', async () => {
  const f = await fixture()
  f.vscode.commands.executeCommand.mockResolvedValue({ title: 'Reviewed title', description: 'Reviewed description',
    researchAreas: ['Engineering'], accessMode: 'PRIVATE' })
  f.client.getResearchObject.mockResolvedValue({ identifier: RO, title: 'Reviewed title',
    shared_link: `https://w3id.org/ro-id/${RO}`, status: 'LIVE', description: 'Reviewed description',
    research_areas: ['Engineering'], access_mode: 'PRIVATE' })
  const annotationBody = { '@context': 'https://schema.org', '@graph': [
    { '@id': './', '@type': 'Dataset', 'https://schema.org/name': 'Local title',
      'https://schema.org/hasPart': { '@id': 'data/result.txt' },
      'https://schema.org/author': { '@id': '#ada' } },
    { '@id': '#ada', '@type': 'https://schema.org/Person', 'https://schema.org/name': 'Ada' },
  ] }
  const result = await f.operation.execute({ repository, crosswalkId: 'arp-rohub', annotationBody })
  const packaged = JSON.parse(await f.zip().file('ro-crate-metadata.json').async('string'))
  expect(packaged['@graph'][0]['https://schema.org/name']).toBe('Local title')
  expect(packaged['@graph'][0]['https://schema.org/hasPart']).toEqual({ '@id': 'data/result.txt' })
  expect(packaged['@graph'][1]['https://schema.org/name']).toBe('Ada')
  expect(f.client.addAnnotation).not.toHaveBeenCalled()
  expect(result.remoteId).toBe(RO)
  expect((await f.readJson('export-log.json'))[0]).toMatchObject({
    crosswalkFile: 'arp-rohub', status: 'success', remoteState: 'metadata-imported',
  })
})

it('sets the native ROHub description from the mapped Schema.org annotation', async () => {
  const f = await fixture()
  f.vscode.commands.executeCommand.mockResolvedValue({ title: 'Local title', description: 'Mapped description',
    researchAreas: ['Engineering'], accessMode: 'PRIVATE' })
  f.client.getResearchObject.mockReset()
    .mockResolvedValueOnce({ title: 'Local title', description: null, research_areas: ['Engineering'], access_mode: 'PRIVATE' })
    .mockResolvedValue({ title: 'Local title', description: 'Mapped description', research_areas: ['Engineering'], access_mode: 'PRIVATE' })
  const annotationBody = { '@context': 'https://schema.org', '@graph': [
    { '@id': './', '@type': 'Dataset', 'https://schema.org/name': 'Local title',
      'https://schema.org/description': 'Mapped description' },
  ] }
  await f.operation.execute({ repository, crosswalkId: 'arp-rohub', annotationBody })
  expect(f.vscode.commands.executeCommand).toHaveBeenCalledWith(
    'rockit.repositories.promptRequiredMetadata',
    expect.objectContaining({ fields: expect.arrayContaining([
      expect.objectContaining({ id: 'description', defaultValue: 'Mapped description' }),
    ]) }),
  )
  expect(f.vscode.commands.executeCommand.mock.calls[0][1].fields).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ id: 'researchAreas' })]),
  )
  expect(f.client.updateResearchObject).toHaveBeenCalledWith(RO, {
    title: 'Local title', description: 'Mapped description', research_areas: ['Engineering'], access_mode: 'PRIVATE',
  }, 'fresh-token')
})

it('waits for server processing rather than reporting success at upload acceptance', async () => {
  const f = await fixture()
  f.client.getJob.mockResolvedValueOnce({ status: 'PENDING' })
  await f.operation.execute({ repository })
  expect(f.client.getJob).toHaveBeenCalledTimes(2)
  expect(f.operation.sleep).toHaveBeenCalledWith(2000)
  expect(f.client.uploadCrate).toHaveBeenCalledTimes(1)
})

it('retries a temporary 504 while the ZIP import job is pending', async () => {
  const f = await fixture()
  f.operation.maxJobPolls = 4
  f.client.getJob.mockReset()
    .mockResolvedValueOnce({ status: 'PENDING' })
    .mockRejectedValueOnce(new RohubApiError('ROHub job lookup failed', 504, 'https://api.rohub.org/api/jobs/id/', 'Gateway Timeout'))
    .mockResolvedValueOnce({ status: 'SUCCESS' })
  const progress = { report: jest.fn() }
  await expect(f.operation.execute({ repository }, progress)).resolves.toMatchObject({ remoteId: RO })
  expect(f.client.getJob).toHaveBeenCalledTimes(3)
  expect(progress.report).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('temporarily unavailable') }))
  expect(progress.report.mock.calls.map(([update]) => update)).toEqual(expect.arrayContaining([
    expect.objectContaining({ message: expect.stringContaining('ZIP import (pending)'), completedSteps: 2, totalSteps: 3 }),
    expect.objectContaining({ message: expect.stringContaining('temporarily unavailable'), completedSteps: 2, totalSteps: 3 }),
  ]))
  expect(progress.report.mock.calls.every(([update]) =>
    Number.isFinite(update.completedSteps) && update.totalSteps === 3)).toBe(true)
  expect(f.client.uploadCrate).toHaveBeenCalledTimes(1)
})

it('records an unknown import state after repeated gateway timeouts', async () => {
  const f = await fixture()
  f.operation.maxJobPolls = 4
  f.client.getJob.mockRejectedValue(new RohubApiError('ROHub job lookup failed', 504, 'https://api.rohub.org/api/jobs/id/', 'Gateway Timeout'))
  await expect(f.operation.execute({ repository })).rejects.toThrow('The ZIP may still be processing')
  expect(f.client.getJob).toHaveBeenCalledTimes(3)
  expect(f.client.addAnnotation).not.toHaveBeenCalled()
  expect((await f.readJson('export-log.json'))[0]).toMatchObject({
    importJobId: JOB, status: 'failed', remoteState: 'import-status-unknown',
  })
})

it('cancels before upload when the native metadata review form is cancelled', async () => {
  const f = await fixture()
  const original = await fs.readFile(path.join(root, 'ro-crate-metadata.json'), 'utf8')
  f.vscode.commands.executeCommand.mockResolvedValue(undefined)
  await expect(f.operation.execute({ repository })).resolves.toEqual({ cancelled: true })
  expect(f.client.uploadCrate).not.toHaveBeenCalled()
  expect(f.client.updateResearchObject).not.toHaveBeenCalled()
  expect(await fs.readFile(path.join(root, 'ro-crate-metadata.json'), 'utf8')).toBe(original)
})

it('imports crosswalk metadata without an annotation POST or native core property writes', async () => {
  const f = await fixture()
  await f.operation.execute({ repository })
  expect(f.client.updateResearchObject).not.toHaveBeenCalled()
  expect(f.client.addAnnotation).not.toHaveBeenCalled()
  expect((await f.readJson('export-log.json'))[0]).toMatchObject({ status: 'success', remoteState: 'metadata-imported' })
})

it('exports an organization author through the ZIP without native projection', async () => {
  const f = await fixture()
  const metadataPath = path.join(root, 'ro-crate-metadata.json')
  const crate = JSON.parse(await fs.readFile(metadataPath, 'utf8'))
  crate['@graph'][0].author = { '@id': '#organization' }
  crate['@graph'].push({ '@id': '#organization', '@type': 'Organization', name: 'Research Lab' })
  await fs.writeFile(metadataPath, JSON.stringify(crate))
  await expect(f.operation.execute({ repository })).resolves.toMatchObject({ remoteId: RO })
  const packaged = JSON.parse(await f.zip().file('ro-crate-metadata.json').async('string'))
  expect(packaged['@graph']).toEqual(expect.arrayContaining([
    expect.objectContaining({ '@type': 'Organization', name: 'Research Lab' }),
  ]))
  expect(f.client.updateResearchObject).not.toHaveBeenCalled()
})

it('identifies the imported RO by the original crate title', async () => {
  const f = await fixture()
  const original = await fs.readFile(path.join(root, 'ro-crate-metadata.json'), 'utf8')
  f.vscode.commands.executeCommand.mockResolvedValue({ title: 'Requested RO title', description: 'Reviewed description',
    researchAreas: ['Engineering'], accessMode: 'PRIVATE' })
  // Discovery still uses the original crate title; the reviewed native title
  // must not be a prerequisite for finding the newly imported object.
  f.client.getResearchObject.mockResolvedValue({ title: 'Requested RO title', description: 'Reviewed description',
    research_areas: ['Engineering'], access_mode: 'PRIVATE' })
  const result = await f.operation.execute({ repository })
  expect(result).toMatchObject({ remoteId: RO, landingPage: `https://w3id.org/ro-id/${RO}` })
  expect(f.client.updateResearchObject).not.toHaveBeenCalled()
  expect((await f.readJson('export-log.json'))[0]).toMatchObject({ pid: RO, datasetName: 'Requested RO title', status: 'success' })
  const packaged = JSON.parse(await f.zip().file('ro-crate-metadata.json').async('string'))
  expect(packaged['@graph'][0].name).toBe('Local title')
  expect(await fs.readFile(path.join(root, 'ro-crate-metadata.json'), 'utf8')).toBe(original)
})

it('does not guess between new ROs matching the original title', async () => {
  const f = await fixture()
  f.vscode.commands.executeCommand.mockResolvedValue({ title: 'Requested RO title', description: 'Description',
    researchAreas: ['Engineering'], accessMode: 'PRIVATE' })
  f.client.listResearchObjects.mockReset().mockResolvedValueOnce([]).mockResolvedValue([
    importedRO(), importedRO({ identifier: '33333333-3333-4333-8333-333333333333' }),
  ])
  await expect(f.operation.execute({ repository })).rejects.toThrow('Several newly imported Research Objects match')
  expect(f.client.updateResearchObject).not.toHaveBeenCalled()
})

it('does not guess native keyword values from unmapped linked entities', async () => {
  const f = await fixture()
  const metadataPath = path.join(root, 'ro-crate-metadata.json')
  const crate = JSON.parse(await fs.readFile(metadataPath, 'utf8'))
  crate['@context'].keywords = 'https://dataverse.org/schema/citation/keyword'
  crate['@context'].keywordValue = 'https://dataverse.org/schema/citation/keywordValue'
  crate['@graph'][0].keywords = [{ '@id': '#word1' }, { '@id': '#word2' }]
  crate['@graph'].push({ '@id': '#word1', name: 'Biology', keywordValue: 'Biology' },
    { '@id': '#word2', name: 'Chemistry', keywordValue: 'Chemistry' })
  await fs.writeFile(metadataPath, JSON.stringify(crate))
  f.client.setKeywords = jest.fn().mockResolvedValue({})
  f.client.getKeywords = jest.fn().mockResolvedValue([{ value: 'Chemistry' }, { value: 'Biology' }])
  await f.operation.execute({ repository })
  expect(f.client.setKeywords).not.toHaveBeenCalled()
  const packaged = JSON.parse(await f.zip().file('ro-crate-metadata.json').async('string'))
  expect(packaged['@graph']).toEqual(expect.arrayContaining([
    expect.objectContaining({ keywordValue: 'Biology' }),
    expect.objectContaining({ keywordValue: 'Chemistry' }),
  ]))
  expect((await f.readJson('export-log.json'))[0].status).toBe('success')
})

it('sets ROHub native keywords from crosswalk-produced Schema.org values', async () => {
  const f = await fixture()
  f.client.setKeywords = jest.fn().mockResolvedValue({})
  f.client.getKeywords = jest.fn().mockResolvedValue([{ value: 'Cica' }, { value: 'Sziámi' }])
  const annotationBody = { '@context': 'https://schema.org', '@graph': [
    { '@id': './', '@type': 'Dataset', 'https://schema.org/keywords': ['Cica', 'Sziámi'] },
  ] }
  await f.operation.execute({ repository, annotationBody })
  expect(f.client.setKeywords).toHaveBeenCalledWith(RO, ['Cica', 'Sziámi'], 'fresh-token')
  expect(f.client.getKeywords).toHaveBeenCalledWith(RO, 'fresh-token')
  const packaged = JSON.parse(await f.zip().file('ro-crate-metadata.json').async('string'))
  expect(packaged['@graph'][0]['https://schema.org/keywords']).toEqual(['Cica', 'Sziámi'])
})

it('retains the actual RO ID when native keyword verification fails', async () => {
  const f = await fixture()
  f.client.setKeywords = jest.fn().mockResolvedValue({})
  f.client.getKeywords = jest.fn().mockResolvedValue([])
  const annotationBody = { '@context': 'https://schema.org', '@graph': [
    { '@id': './', '@type': 'Dataset', 'https://schema.org/keywords': ['Cica'] },
  ] }
  await expect(f.operation.execute({ repository, annotationBody })).rejects.toThrow('did not retain the exported keywords')
  const [entry] = await f.readJson('export-log.json')
  expect(entry).toMatchObject({ status: 'failed', pid: RO, remoteState: 'verifying-metadata' })
  expect(entry.rohubFileState).toBeUndefined()
  expect(f.client.uploadCrate).toHaveBeenCalledTimes(1)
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

it.each(['Task done successfully', undefined, { identifier: JOB }, { ro: RO }])('resolves the RO independently of the job output (%s)', async output => {
  const f = await fixture()
  f.client.getJob.mockResolvedValue({ identifier: JOB, status: 'SUCCESS', output })
  await expect(f.operation.execute({ repository })).resolves.toMatchObject({ importJobId: JOB })
  expect(f.client.addAnnotation).not.toHaveBeenCalled()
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
  f.client.listResearchObjects.mockReset().mockResolvedValueOnce([{ identifier: 'old-ro' }])
    .mockResolvedValueOnce([{ identifier: 'old-ro' }, importedRO()])
  const result = await f.operation.execute({ repository })
  expect(f.client.listResearchObjects).toHaveBeenCalledTimes(2)
  expect(f.client.whoAmI).toHaveBeenCalledWith('fresh-token', 10000)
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
  expect(f.operation.sleep).toHaveBeenCalledWith(1500)
})

it.each([
  [[importedRO(), importedRO({ identifier: '33333333-3333-4333-8333-333333333333' })]],
  [[importedRO({ owner: 'someone-else' })]],
  [[importedRO({ title: 'Different title' })]],
  [[importedRO({ created_on: '2020-01-01T12:00:00Z' })]],
  [[importedRO({ created_on: 'invalid' })]],
])('records pending metadata verification instead of guessing from unsuitable candidates (%#)', async candidates => {
  const f = await fixture()
  f.client.listResearchObjects.mockResolvedValueOnce([]).mockResolvedValue(candidates)
  await expect(f.operation.execute({ repository })).rejects.toThrow('identified for keyword verification')
  expect(f.client.updateResearchObject).not.toHaveBeenCalled()
  expect((await f.readJson('export-log.json'))[0]).toMatchObject({ status: 'failed', remoteState: 'metadata-pending' })
})

it('does not select a same-title RO that existed before the upload', async () => {
  const f = await fixture()
  f.client.listResearchObjects.mockReset().mockResolvedValue([importedRO()])
  await expect(f.operation.execute({ repository })).rejects.toThrow('identified for keyword verification')
  expect(f.client.updateResearchObject).not.toHaveBeenCalled()
})

it('does not upload if the pre-import account snapshot remains unavailable', async () => {
  const f = await fixture()
  f.client.listResearchObjects.mockReset().mockRejectedValue(new Error('offline'))
  await expect(f.operation.execute({ repository })).rejects.toThrow('Export has not started: offline')
  expect(f.client.uploadCrate).not.toHaveBeenCalled()
})

it('records the real lookup error if post-import discovery remains unavailable', async () => {
  const f = await fixture()
  f.client.listResearchObjects.mockReset().mockResolvedValueOnce([]).mockRejectedValue(new Error('offline'))
  await expect(f.operation.execute({ repository })).rejects.toThrow('ROHub ID lookup failed: offline')
  expect((await f.readJson('export-log.json'))[0]).toMatchObject({ status: 'failed', remoteState: 'metadata-pending' })
})

it('retries transient post-import search errors and retains the discovered RO ID', async () => {
  const f = await fixture()
  f.client.listResearchObjects.mockReset().mockResolvedValueOnce([])
    .mockRejectedValueOnce(new Error('temporary search failure')).mockResolvedValue([importedRO()])
  const result = await f.operation.execute({ repository })
  expect(result.remoteId).toBe(RO)
  expect((await f.readJson('export-log.json'))[0].pid).toBe(RO)
})

it('keeps polling when search indexing takes more than the old three attempts', async () => {
  const f = await fixture()
  f.client.listResearchObjects.mockReset().mockResolvedValueOnce([])
    .mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([])
    .mockResolvedValueOnce([]).mockResolvedValue([importedRO()])
  expect((await f.operation.execute({ repository })).remoteId).toBe(RO)
})

it('ignores a malformed link on another search result without abandoning the valid import', async () => {
  const f = await fixture()
  f.client.listResearchObjects.mockReset().mockResolvedValueOnce([]).mockResolvedValue([
    importedRO({ identifier: '33333333-3333-4333-8333-333333333333', shared_link: 'invalid url' }), importedRO(),
  ])
  expect((await f.operation.execute({ repository })).remoteId).toBe(RO)
})

it('replaces legacy import-job API links with the public portal when listing history', async () => {
  const f = await fixture()
  await f.operation.execute({ repository })
  const records = await f.readJson('export-log.json')
  delete records[0].pid
  records[0].target = `https://api.rohub.org/api/jobs/${JOB}/`
  await fs.writeFile(path.join(root, '.rockit', 'export-log.json'), JSON.stringify(records))
  const [target] = await f.operation.listTargets({ repository })
  expect(target.pid).toBe('')
  expect(target.target).toBe('https://www.rohub.org/')
})
