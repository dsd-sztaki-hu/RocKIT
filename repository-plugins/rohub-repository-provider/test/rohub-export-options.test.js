const { prepareRohubExport, verifyRohubExport } = require('../src/rohub-export-options')

const details = { title: 'A useful title', description: 'A useful description', researchAreas: ['Biology', 'Chemistry'] }
function fixture(values = details, accessMode = 'PRIVATE', researchAreas = ['Biology', 'Chemistry']) {
  const vscode = { commands: { executeCommand: jest.fn().mockResolvedValue(values) } }
  const client = { listResearchAreas: jest.fn().mockResolvedValue([{ name: 'Biology' }, { name: 'Chemistry' }]),
    searchUsers: jest.fn().mockResolvedValue([{ username: 'ada', identifier: 'user-a' }]) }
  return { vscode, client, token: async () => 'token', metadata: { title: 'Crate title', description: 'Crate description' }, accessMode, researchAreas }
}

it('uses the review form, fetched research areas and exact existing editor usernames', async () => {
  const f = fixture({ ...details, editors: 'ada, ada' })
  await expect(prepareRohubExport(f)).resolves.toEqual({ title: details.title, description: details.description,
    research_areas: ['Biology', 'Chemistry'], access_mode: 'PRIVATE', editors: ['ada'] })
  const prompt = f.vscode.commands.executeCommand.mock.calls[0][1]
  expect(prompt.fields.find(v => v.id === 'description').defaultValue).toBe('Crate description')
  expect(prompt.fields.find(v => v.id === 'researchAreas')).toBeUndefined()
  expect(prompt.fields.find(v => v.id === 'accessMode')).toBeUndefined()
  expect(f.client.searchUsers).toHaveBeenCalledTimes(1)
})
it('cancels without configuring anything', async () => {
  const f = fixture(null)
  expect(await prepareRohubExport(f)).toBeUndefined()
  expect(f.client.searchUsers).not.toHaveBeenCalled()
})
it.each([
  { description: 'null' }, { description: '<p>null</p>' }, { description: '<p>&nbsp;</p>' },
  { title: 'x'.repeat(251) },
  { editors: 'unknown' },
])('validates all chosen native details before upload (%j)', async invalid => {
  await expect(prepareRohubExport(fixture({ ...details, ...invalid }))).rejects.toThrow('Export has not started')
})
it.each([{ researchAreas: [] }, { researchAreas: ['invented'] }])('rejects invalid application-selected research areas ($researchAreas)', async ({ researchAreas }) => {
  const f = fixture(details, 'PRIVATE', researchAreas)
  await expect(prepareRohubExport(f)).rejects.toThrow('valid ROHub research area')
  expect(f.vscode.commands.executeCommand).not.toHaveBeenCalled()
})
it.each(['', 'invented', null])('rejects an invalid application-selected visibility (%s)', async accessMode => {
  const f = fixture(details, accessMode)
  await expect(prepareRohubExport(f)).rejects.toThrow('valid ROHub visibility')
  expect(f.client.listResearchAreas).not.toHaveBeenCalled()
  expect(f.vscode.commands.executeCommand).not.toHaveBeenCalled()
})
it('rejects a missing application-selected visibility', async () => {
  const f = fixture()
  delete f.accessMode
  await expect(prepareRohubExport(f)).rejects.toThrow('valid ROHub visibility')
  expect(f.client.listResearchAreas).not.toHaveBeenCalled()
  expect(f.vscode.commands.executeCommand).not.toHaveBeenCalled()
})
it('checks actual stored native fields rather than treating HTTP success as completion', () => {
  const expected = { title: 'Title', description: 'Description', research_areas: ['Biology'], access_mode: 'PRIVATE', editors: ['ada'] }
  expect(() => verifyRohubExport({ ...expected, editors: [{ username: 'ada' }] }, expected)).not.toThrow()
  for (const invalid of [{ description: null }, { research_areas: [] }, { access_mode: 'PUBLIC' }, { editors: [] }]) {
    expect(() => verifyRohubExport({ ...expected, ...invalid }, expected)).toThrow('did not retain')
  }
})
