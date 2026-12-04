const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { RohubUpdateOperation } = require('../src/rohub-update-operation')

const RO = '11111111-1111-4111-8111-111111111111'
const repository = { id: 'account', baseUrl: 'https://api.rohub.org' }
const target = { pid: RO, recordId: 'import:job', importJobId: 'job' }
const iri = `https://w3id.org/ro-id/${RO}`
const uri = fsPath => ({ fsPath, scheme: 'file' })
const context = { '@vocab': 'https://schema.org/', author: { '@id': 'https://schema.org/author', '@type': '@id' }, license: { '@id': 'https://schema.org/license', '@type': '@id' } }
const old = { identifier: 'old-user', display_name: 'Zoltán', username: 'old@example.org' }
const me = { identifier: 'my-user', display_name: 'Kadosa', username: 'me@example.org' }
const sha = value => createHash('sha256').update(value).digest('hex')
const crate = () => ({ '@context': context, '@graph': [
  { '@id': './', '@type': 'Dataset', name: 'Title', description: 'A useful description', author: { '@id': '#old' }, keywords: ['one'], license: 'https://creativecommons.org/publicdomain/zero/1.0/' },
  { '@id': '#old', '@type': 'Person', name: 'Zoltán', email: 'old@example.org' },
  { '@id': 'data/result.txt', '@type': 'File', name: 'result.txt' },
] })
let root
async function fixture() {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'rockit-rohub-update-'))
  await fs.mkdir(path.join(root, 'data')); await fs.mkdir(path.join(root, '.rockit'))
  const filename = path.join(root, 'ro-crate-metadata.json'), logname = path.join(root, '.rockit/export-log.json')
  const write = value => fs.writeFile(filename, JSON.stringify(value))
  await write(crate()); await fs.writeFile(path.join(root, 'data/result.txt'), 'bytes')
  await fs.writeFile(logname, JSON.stringify([{ ...target, repositoryId: repository.id, repository: repository.baseUrl,
    status: 'success', syncType: 'create', lastSuccessfulActionAt: '2026-01-01T00:00:00.000Z', target: 'https://www.rohub.org/ro' }]))
  const state = { title: 'Title', description: 'A useful description', research_areas: ['Acoustics'], shared_link: iri }
  let authors = [old], keywords = ['one'], license = { url: 'https://creativecommons.org/publicdomain/zero/1.0/' }
  const users = [old, me]
  const resources = [{ identifier: 'file', path: '/data/result.txt', name: 'result.txt', description: '', download_url: 'https://storage/file', shared_link: `${iri}/resources/file` }]
  let bytes = Buffer.from('bytes')
  let staleAuthors = false, staleFileMetadata = false
  const client = {
    getResearchObject: jest.fn(async () => ({ ...state })),
    listResearchAreas: jest.fn(async () => [{ name: 'Acoustics' }, { name: 'Biology' }]),
    getAuthors: jest.fn(async () => authors),
    getKeywords: jest.fn(async () => [{ identifier: 'keyword-record', ro: RO, keywords }]),
    getLicense: jest.fn(async () => license),
    searchUsers: jest.fn(async query => users.filter(v => [v.username, v.display_name].includes(query))),
    createExternalUser: jest.fn(async data => { const user = { identifier: 'created-user', username: data.user_id, display_name: data.display_name, email: data.email }; users.push(user); return user }),
    updateResearchObject: jest.fn(async (_, data) => Object.assign(state, data)),
    setAuthors: jest.fn(async (_, ids) => { authors = ids.map(id => users.find(v => v.identifier === id)) }),
    setKeywords: jest.fn(async (_, value) => { keywords = value }),
    listLicenses: jest.fn(async () => [{ identifier: 'cc0-1.0', url: 'https://creativecommons.org/publicdomain/zero/1.0/' }, { identifier: 'cc-by-4.0', url: 'https://creativecommons.org/licenses/by/4.0/' }]),
    setLicense: jest.fn(async (_, id) => { license = id ? (await client.listLicenses()).find(v => v.identifier === id) : null }),
    listResources: jest.fn(async () => resources), listFolders: jest.fn(async () => []),
    resourceHash: jest.fn(async () => sha(bytes)),
    uploadResource: jest.fn(async (_, id, file, fields) => {
      bytes = await fs.readFile(file)
      if (!id) resources.push({ identifier: 'new-file', path: '/data/result.txt', name: 'result.txt', download_url: 'https://storage/new-file', shared_link: `${iri}/resources/new-file`, ...fields })
      else Object.assign(resources.find(v => v.identifier === id), fields)
      return { identifier: id || 'new-file' }
    }),
    getResource: jest.fn(async id => resources.find(v => v.identifier === id)),
    deleteResource: jest.fn(async id => {
      const index = resources.findIndex(resource => resource.identifier === id)
      if (index >= 0) resources.splice(index, 1)
    }),
    updateResource: jest.fn(async (id, fields) => Object.assign(resources.find(v => v.identifier === id), fields)),
    createFolder: jest.fn(async () => ({ identifier: 'folder' })),
    authorizedJson: jest.fn(async () => ({ resource_type: ['Data'] })),
    downloadCrateMetadata: jest.fn(async () => ({ '@context': context, '@graph': [
      { '@id': './', '@type': 'Dataset', name: state.title, description: state.description,
        author: (staleAuthors ? [old] : authors).map(v => ({ '@id': `https://native/person/${v.identifier}` })), keywords,
        ...(license ? { license: license.url } : {}) },
      ...(staleAuthors ? [old] : authors).map(v => ({ '@id': `https://native/person/${v.identifier}`, '@type': 'Person', name: v.display_name, email: v.username })),
      ...resources.map(v => ({ '@id': v.shared_link, '@type': 'File', name: staleFileMetadata ? 'Old file label' : v.title || v.name, description: v.description || '' })),
    ] })),
  }
  const ui = { showQuickPick: jest.fn(async (items, options) => options.canPickMany ? [items[0]] : items.find(v => v.user)), showInputBox: jest.fn(), showWarningMessage: jest.fn() }
  const vscode = { Uri: { joinPath: (u, ...parts) => uri(path.join(u.fsPath, ...parts)) }, FileType: { Directory: 2 }, window: ui,
    workspace: { workspaceFolders: [{ uri: uri(root) }], fs: {
      readFile: u => fs.readFile(u.fsPath), writeFile: (u, data) => fs.writeFile(u.fsPath, data),
      stat: async u => ({ type: (await fs.stat(u.fsPath)).isDirectory() ? 2 : 1 }),
    } } }
  const operation = new RohubUpdateOperation({ vscode, clientFactory: () => client, authentication: { accessToken: async () => 'token' }, sleep: async () => {} })
  return { client, state, resources, ui, operation, write, log: async () => JSON.parse(await fs.readFile(logname, 'utf8')),
    run: () => operation.execute({ repository, exportTarget: target }), stale: () => { staleAuthors = true }, staleFiles: () => { staleFileMetadata = true } }
}
afterEach(async () => { if (root) await fs.rm(root, { recursive: true, force: true }); root = undefined })
const addMe = local => { local['@graph'][0].author = [{ '@id': '#old' }, { '@id': '#me' }]; local['@graph'].push({ '@id': '#me', '@type': 'Person', name: 'Kadosa', email: 'me@example.org' }); return local }

it('compares native metadata and performs no writes when values/files already match', async () => {
  const f = await fixture()
  expect(await f.run()).toMatchObject({ remoteId: RO, updatedMetadataCount: 0, uploadedFileCount: 0 })
  for (const name of ['updateResearchObject', 'setAuthors', 'setKeywords', 'setLicense', 'uploadResource', 'updateResource']) expect(f.client[name]).not.toHaveBeenCalled()
  expect(f.client.getAuthors).toHaveBeenCalled()
  expect(f.client.downloadCrateMetadata).toHaveBeenCalled()
  expect((await f.log())[0].rohubFileState.version).toBe(2)
})
it('skips an unidentified author and completes keyword updates without prompting', async () => {
  const f = await fixture(), local = crate()
  local['@graph'][0].author = { '@id': '#unidentified' }
  local['@graph'][0].keywords = ['new keyword']
  local['@graph'].push({ '@id': '#unidentified', '@type': 'Person', name: 'Name-only author' })
  await f.write(local)
  f.client.searchUsers.mockResolvedValue([])
  expect(await f.run()).toMatchObject({
    skippedAuthors: [{ name: 'Name-only author', reason: 'No matching ROHub person' }],
  })
  expect(f.client.setKeywords).toHaveBeenCalledWith(RO, ['new keyword'], 'token')
  expect(f.client.setAuthors).not.toHaveBeenCalled()
  expect(f.client.createExternalUser).not.toHaveBeenCalled()
  expect(f.ui.showInputBox).not.toHaveBeenCalled()
  expect(f.ui.showQuickPick).not.toHaveBeenCalled()
  expect(f.ui.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('Name-only author'))
  expect((await f.log())[0].status).toBe('success')
})

it('updates authors through the dedicated API and verifies generated metadata without modifying local files', async () => {
  const f = await fixture(), local = addMe(crate()); await f.write(local)
  expect(await f.run()).toMatchObject({ remoteId: RO, updatedMetadataCount: 1 })
  expect(f.client.setAuthors).toHaveBeenCalledWith(RO, ['old-user', 'my-user'], 'token')
  expect(f.client.uploadResource).not.toHaveBeenCalled()
  expect(f.client.createExternalUser).not.toHaveBeenCalled()
  expect(await fs.readFile(path.join(root, 'ro-crate-metadata.json'), 'utf8')).toBe(JSON.stringify(local))
  expect((await f.log())[0]).toMatchObject({ pid: RO, status: 'success', syncType: 'update' })
})
it('does not mark success when the native authors update succeeds but the generated crate still has old authors', async () => {
  const f = await fixture(); await f.run(); const before = (await f.log())[0].rohubFileState
  await f.write(addMe(crate())); f.stale()
  await expect(f.run()).rejects.toThrow('RO-Crate authors')
  expect(f.client.setAuthors).toHaveBeenCalledTimes(1)
  expect((await f.log())[0]).toMatchObject({ status: 'failed', rohubFileState: before })
  expect(f.client.uploadResource).not.toHaveBeenCalled()
})
it('sets missing native description/research areas before author operations', async () => {
  const f = await fixture(); f.state.description = null; f.state.research_areas = []; await f.write(addMe(crate()))
  await f.run()
  expect(f.client.updateResearchObject).toHaveBeenCalledWith(RO, { title: 'Title', description: 'A useful description', research_areas: ['Acoustics'] }, 'token')
  expect(f.ui.showQuickPick).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ canPickMany: true }))
  expect(f.client.updateResearchObject.mock.invocationCallOrder[0]).toBeLessThan(f.client.setAuthors.mock.invocationCallOrder[0])
})
it('cancels without writes when research-area selection is cancelled', async () => {
  const f = await fixture(); f.state.research_areas = []; f.ui.showQuickPick.mockResolvedValue(undefined)
  expect(await f.run()).toEqual({ cancelled: true })
  expect(f.client.updateResearchObject).not.toHaveBeenCalled()
  expect((await f.log())[0].status).toBe('success')
})it('keeps a valid native research-area choice when the profile uses a different classification vocabulary', async () => {  const f = await fixture(), local = crate()  local['@context'] = { ...context, subject: 'http://purl.org/dc/terms/subject' }  local['@graph'][0].subject = 'A profile-specific classification'; await f.write(local)  f.state.research_areas = []  await f.run(); expect(f.ui.showQuickPick).toHaveBeenCalledTimes(1)  jest.clearAllMocks(); await f.run()  expect(f.ui.showQuickPick).not.toHaveBeenCalled()  expect(f.client.updateResearchObject).not.toHaveBeenCalled()})
it('does not trust HTTP success when native required fields were not retained', async () => {
  const f = await fixture(); f.state.description = null; f.client.updateResearchObject.mockResolvedValue({})
  await expect(f.run()).rejects.toThrow('did not retain')
  expect(f.client.setAuthors).not.toHaveBeenCalled(); expect(f.client.uploadResource).not.toHaveBeenCalled()
})
it('updates and clears declared keywords/authors/licence through their dedicated operations', async () => {
  const f = await fixture(), local = crate()
  Object.assign(local['@graph'][0], { author: [], keywords: [], license: [] }); await f.write(local)
  await f.run()
  expect(f.client.setAuthors).toHaveBeenCalledWith(RO, [], 'token')
  expect(f.client.setKeywords).toHaveBeenCalledWith(RO, [], 'token')
  expect(f.client.setLicense).toHaveBeenCalledWith(RO, undefined, 'token')
})it('removes optional native associations when the properties are removed from the local crate', async () => {  const f = await fixture(), local = crate()  delete local['@graph'][0].author; delete local['@graph'][0].keywords; delete local['@graph'][0].license  await f.write(local); await f.run()  expect(f.client.setAuthors).toHaveBeenCalledWith(RO, [], 'token')  expect(f.client.setKeywords).toHaveBeenCalledWith(RO, [], 'token')  expect(f.client.setLicense).toHaveBeenCalledWith(RO, undefined, 'token')  expect(f.client.createExternalUser).not.toHaveBeenCalled()})
it('resolves licence URLs to catalogue IDs', async () => {
  const f = await fixture(), local = crate(); local['@graph'][0].license = 'https://creativecommons.org/licenses/by/4.0/'; await f.write(local)
  await f.run(); expect(f.client.setLicense).toHaveBeenCalledWith(RO, 'cc-by-4.0', 'token')
})
it('connects a uniquely matching existing name-only author without prompting', async () => {
  const f = await fixture(), local = addMe(crate()); delete local['@graph'].at(-1).email; await f.write(local)
  await f.run()
  expect(f.ui.showQuickPick).not.toHaveBeenCalled()
  expect(f.client.setAuthors).toHaveBeenCalledWith(RO, ['old-user', 'my-user'], 'token')
})
it('skips a missing ORCID author, connects an existing user and completes other updates', async () => {
  const f = await fixture(), local = addMe(crate())
  local['@graph'][0].author.push({ '@id': '#missing' })
  local['@graph'].push({ '@id': '#missing', '@type': 'Person', name: 'Missing colleague',
    identifier: { '@type': 'PropertyValue', propertyID: 'ORCID', value: '0000-0002-1825-0097' } })
  local['@graph'][0].keywords = ['revised']
  await f.write(local)
  const result = await f.run()
  expect(result.skippedAuthors).toEqual([{ name: 'Missing colleague', reason: 'No matching ROHub person' }])
  expect(f.client.createExternalUser).not.toHaveBeenCalled()
  expect(f.client.setAuthors).toHaveBeenCalledWith(RO, ['old-user', 'my-user'], 'token')
  expect(f.client.setKeywords).toHaveBeenCalledWith(RO, ['revised'], 'token')
  expect(f.ui.showQuickPick).not.toHaveBeenCalled()
  expect(f.ui.showInputBox).not.toHaveBeenCalled()
  expect(f.ui.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('Missing colleague'))
})

it('skips ambiguous people without selecting or creating an account', async () => {
  const f = await fixture(), local = addMe(crate())
  f.client.searchUsers.mockResolvedValue([me, { ...me, identifier: 'duplicate-user' }])
  await f.write(local)
  const result = await f.run()
  expect(result.skippedAuthors).toEqual([{ name: 'Kadosa', reason: 'Multiple matching ROHub people' }])
  expect(f.client.setAuthors).not.toHaveBeenCalled()
  expect(f.client.createExternalUser).not.toHaveBeenCalled()
  expect(f.ui.showQuickPick).not.toHaveBeenCalled()
  expect(f.ui.showInputBox).not.toHaveBeenCalled()
})

it('uploads changed bytes on the same RO, verifies the remote bytes and skips unchanged file downloads next time', async () => {
  const f = await fixture(); await f.run(); jest.clearAllMocks()
  await fs.writeFile(path.join(root, 'data/result.txt'), 'changed')
  expect(await f.run()).toMatchObject({ uploadedFileCount: 1 })
  expect(f.client.uploadResource).toHaveBeenCalledWith(RO, 'file', expect.any(String), {}, 'token')
  expect(f.client.resourceHash).toHaveBeenCalledTimes(1)
  jest.clearAllMocks(); await f.run()
  expect(f.client.uploadResource).not.toHaveBeenCalled(); expect(f.client.resourceHash).not.toHaveBeenCalled()
  expect(f.client.getResearchObject).toHaveBeenCalled()
})
it('adds missing payload files in folders and verifies the returned resource ID', async () => {
  const f = await fixture(); f.resources.splice(0)
  expect(await f.run()).toMatchObject({ uploadedFileCount: 1 })
  expect(f.client.createFolder).toHaveBeenCalledWith(RO, { name: 'data' }, 'token')
  expect(f.client.uploadResource).toHaveBeenCalledWith(RO, undefined, expect.any(String), expect.objectContaining({ folder: 'folder', type: 'Data' }), 'token')
})

it('removes remote payload when its local File entity is removed, including the last file', async () => {
  const f = await fixture()
  await f.run()
  const local = crate()
  local['@graph'].pop()
  await f.write(local)
  const result = await f.run()
  expect(result.removedFileCount).toBe(1)
  expect(f.client.deleteResource).toHaveBeenCalledWith('file', 'token')
  expect(f.resources).toEqual([])
  expect((await f.log())[0].rohubFileState.files).toEqual({})
  expect(await fs.readFile(path.join(root, 'data/result.txt'), 'utf8')).toBe('bytes')
  jest.clearAllMocks()
  await f.run()
  expect(f.client.deleteResource).not.toHaveBeenCalled()
})

it('removes an absent payload file even after an older update dropped its hash baseline', async () => {
  const f = await fixture(), local = crate()
  local['@graph'].pop()
  await f.write(local)
  await f.run()
  expect(f.client.deleteResource).toHaveBeenCalledWith('file', 'token')
})

it('keeps the previous baseline and retries if remote deletion was not retained', async () => {
  const f = await fixture()
  await f.run()
  const before = (await f.log())[0].rohubFileState
  const local = crate()
  local['@graph'].pop()
  await f.write(local)
  f.client.deleteResource.mockResolvedValueOnce({})
  await expect(f.run()).rejects.toThrow('still contains a removed file')
  expect((await f.log())[0]).toMatchObject({ status: 'failed', rohubFileState: before })
  await f.run()
  expect(f.resources).toEqual([])
  expect((await f.log())[0].status).toBe('success')
})
it('updates file metadata without reuploading unchanged bytes', async () => {
  const f = await fixture(), local = crate(); local['@graph'][2].name = 'Revised title'; await f.write(local)
  await f.run(); expect(f.client.updateResource).toHaveBeenCalledWith('file', { title: 'Revised title' }, 'token')
  expect(f.client.uploadResource).not.toHaveBeenCalled()
})it('does not report success when native file metadata matches but the generated crate remains stale', async () => {  const f = await fixture(); await f.run(); f.staleFiles(); jest.clearAllMocks()  await expect(f.run()).rejects.toThrow('generated RO-Crate does not reflect the title')  expect(f.client.uploadResource).not.toHaveBeenCalled()  expect(f.client.updateResource).not.toHaveBeenCalled()  expect((await f.log())[0].status).toBe('failed')})
it('excludes ROHub-generated root files and rejects targets without an RO ID', async () => {
  const f = await fixture(); await fs.writeFile(path.join(root, 'ro-crate-preview.html'), 'preview')
  await f.run(); expect(f.client.uploadResource).not.toHaveBeenCalled()
  await expect(f.operation.execute({ repository, exportTarget: { importJobId: RO } })).rejects.toThrow('Research Object ID')
})it('compares current remote metadata even when local file fingerprints did not change', async () => {  const f = await fixture(); await f.run(); jest.clearAllMocks()  f.state.description = 'A remote-only description edit'  await f.run()  expect(f.client.updateResearchObject).toHaveBeenCalledWith(RO, expect.objectContaining({ description: 'A useful description' }), 'token')  expect(f.client.resourceHash).not.toHaveBeenCalled()})it('silently skips an unmappable licence and completes supported metadata updates', async () => {
  const f = await fixture(), local = crate()  local['@graph'][0].description = 'Changed description'
  local['@graph'][0].keywords = ['updated keyword']
  local['@graph'][0].license = 'https://unknown.example/license'
  await f.write(local)
  const result = await f.run()
  expect(result.warnings).toEqual([])
  expect(f.client.updateResearchObject).toHaveBeenCalledWith(RO,
    expect.objectContaining({ description: 'Changed description' }), 'token')
  expect(f.client.setKeywords).toHaveBeenCalledWith(RO, ['updated keyword'], 'token')
  expect(f.client.setLicense).not.toHaveBeenCalled()
  expect(f.ui.showWarningMessage).not.toHaveBeenCalled()
  expect((await f.log())[0].status).toBe('success')
  expect(f.client.uploadResource).not.toHaveBeenCalled()})it('rejects conflicting metadata for two entities referring to the same payload before writes', async () => {  const f = await fixture(), local = crate()  local['@graph'][0].description = 'Changed description'  local['@graph'].push({ '@id': '#alias', '@type': 'File', name: 'Other name', contentUrl: 'data/result.txt' })  await f.write(local)  await expect(f.run()).rejects.toThrow('Local file entities disagree')  expect(f.client.updateResearchObject).not.toHaveBeenCalled()  expect(f.client.uploadResource).not.toHaveBeenCalled()})it('does not advance the file baseline when payload verification fails', async () => {  const f = await fixture(); await f.run(); const before = (await f.log())[0].rohubFileState  await fs.writeFile(path.join(root, 'data/result.txt'), 'new bytes')  f.client.resourceHash.mockResolvedValue(sha('wrong bytes'))  await expect(f.run()).rejects.toThrow('file content verification failed')  expect((await f.log())[0]).toMatchObject({ status: 'failed', rohubFileState: before })})it('removes obsolete graph/metadata cache fields when upgrading an older export record', async () => {  const f = await fixture(), entries = await f.log()  Object.assign(entries[0], { rohubGraphSyncVersion: 1, rohubLocalState: { version: 1, files: { 'data/result.txt': { sha256: sha('bytes'), entitySha256: 'unused' } } } })  await fs.writeFile(path.join(root, '.rockit/export-log.json'), JSON.stringify(entries))  await f.run()  expect((await f.log())[0].rohubGraphSyncVersion).toBeUndefined()  expect((await f.log())[0].rohubLocalState).toBeUndefined()  expect(f.client.resourceHash).not.toHaveBeenCalled()})
