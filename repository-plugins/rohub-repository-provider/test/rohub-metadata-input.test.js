const { RohubMetadataUpdate, UpdateCancelled } = require('../src/rohub-metadata-update')
const { withRepositoryProgress } = require('../src/repository-progress')

it.each(['input', 'choose'])('hides the application load mask before opening %s and restores it afterward', async method => {
  let awaitingInput = false
  const reports = []
  const vscode = { commands: { executeCommand: jest.fn(async (_, report) => {
    await Promise.resolve()
    reports.push(report)
    if (report.awaitingInput !== undefined) awaitingInput = report.awaitingInput
  }) } }
  const input = { progressContext: { providerId: 'rohub', operationId: 'update-1', commandId: 'rockit.repositories.reportProgress' } }
  for (const outcome of ['answer', 'cancel', 'error']) {
    reports.length = 0
    const ui = {
      showInputBox: jest.fn(async () => {
        expect(awaitingInput).toBe(true)
        if (outcome === 'error') throw new Error('Input failed')
        return outcome === 'cancel' ? undefined : 'person@example.org'
      }),
      showQuickPick: jest.fn(async () => {
        expect(awaitingInput).toBe(true)
        if (outcome === 'error') throw new Error('Input failed')
        return outcome === 'cancel' ? undefined : { label: 'Matching person' }
      }),
    }
    const operation = withRepositoryProgress(vscode, 'rohub', input, {}, async progress => {
      await progress.report({ message: 'Preparing metadata...' })
      const metadata = new RohubMetadataUpdate({ ui, progress })
      return method === 'input' ? metadata.input({ prompt: 'Identify the author' })
        : metadata.choose([{ label: 'Matching person' }], { placeHolder: 'Choose the author' })
    })
    if (outcome === 'cancel') await expect(operation).rejects.toBeInstanceOf(UpdateCancelled)
    else if (outcome === 'error') await expect(operation).rejects.toThrow('Input failed')
    else await expect(operation).resolves.toBeDefined()
    expect(reports.filter(v => v.awaitingInput !== undefined).map(v => v.awaitingInput)).toEqual([true, false])
    expect(awaitingInput).toBe(false)
  }
})

it('reuses an author already associated with this RO without prompting for identity', async () => {
  const ui = { showInputBox: jest.fn(), showQuickPick: jest.fn() }
  const client = { searchUsers: jest.fn() }
  const metadata = new RohubMetadataUpdate({ ui, client })
  const source = { name: 'Zoltán Tóth' }
  const user = { identifier: 'existing-rohub-person', name: 'Tóth Zoltán' }
  expect(await metadata.resolveAuthor(source, [user])).toEqual({ source, user })
  expect(ui.showInputBox).not.toHaveBeenCalled()
  expect(ui.showQuickPick).not.toHaveBeenCalled()
  expect(client.searchUsers).not.toHaveBeenCalled()
})
