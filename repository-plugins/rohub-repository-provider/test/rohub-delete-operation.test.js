const { RohubDeleteOperation } = require('../src/rohub-delete-operation')
const { RohubClient } = require('../src/rohub-client')

const RO = '11111111-1111-4111-8111-111111111111'
const JOB = '22222222-2222-4222-8222-222222222222'
const repository = { id: 'account-a', baseUrl: 'https://api.rohub.org', providerId: 'rohub' }
const exportTarget = { pid: RO, repositoryId: repository.id, repository: repository.baseUrl, importJobId: 'old-import-job' }
const input = { repository, exportTarget }
function fixture() {
  const client = { deleteResearchObject: jest.fn().mockResolvedValue({ identifier: JOB }),
    getJob: jest.fn().mockResolvedValue({ status: 'SUCCESS', output: 'Task done successfully' }) }
  const authentication = { accessToken: jest.fn().mockResolvedValue('fresh-token') }
  const sleep = jest.fn().mockResolvedValue(undefined)
  // No workspace filesystem is provided: deletion must not alter local data.
  const operation = new RohubDeleteOperation({ vscode: {}, clientFactory: () => client, authentication, sleep, maxJobPolls: 2 })
  return { client, authentication, operation, sleep }
}

it('deletes the selected RO using its account and waits for background completion', async () => {
  const f = fixture()
  f.client.getJob.mockResolvedValueOnce({ status: 'PENDING' })
  await expect(f.operation.execute(input)).resolves.toEqual({ providerId: 'rohub', remoteId: RO, deleted: true, deletionJobId: JOB })
  expect(f.client.deleteResearchObject).toHaveBeenCalledTimes(1)
  expect(f.client.deleteResearchObject).toHaveBeenCalledWith(RO, 'fresh-token')
  expect(f.client.getJob).toHaveBeenNthCalledWith(1, JOB, 'fresh-token')
  expect(f.client.getJob).toHaveBeenCalledTimes(2)
  expect(f.authentication.accessToken).toHaveBeenCalledTimes(3)
  expect(f.sleep).toHaveBeenCalledWith(2000)
})
it.each([
  { ...input, repository: undefined },
  { ...input, exportTarget: undefined },
  { ...input, exportTarget: { ...exportTarget, pid: '' } },
  { ...input, exportTarget: { ...exportTarget, pid: 'not-an-ro' } },
  { ...input, exportTarget: { ...exportTarget, pid: JOB, importJobId: JOB } },
  { ...input, exportTarget: { ...exportTarget, repositoryId: 'other-account' } },
  { ...input, exportTarget: { ...exportTarget, repository: 'https://different.example' } },
])('rejects missing or mismatched targets before authentication or remote writes (%#)', async invalid => {
  const f = fixture()
  await expect(f.operation.execute(invalid)).rejects.toThrow()
  expect(f.authentication.accessToken).not.toHaveBeenCalled()
  expect(f.client.deleteResearchObject).not.toHaveBeenCalled()
})
it.each(['FAILURE', 'REVOKED', 'WARNING', 'UNKNOWN', undefined])('does not report deletion success for job status %s', async status => {
  const f = fixture()
  f.client.getJob.mockResolvedValue({ status, output: 'Deletion was refused' })
  await expect(f.operation.execute(input)).rejects.toThrow()
  expect(f.client.deleteResearchObject).toHaveBeenCalledTimes(1)
})
it('keeps an uncompleted job distinct from successful deletion', async () => {
  const f = fixture()
  f.client.getJob.mockResolvedValue({ status: 'STARTED' })
  await expect(f.operation.execute(input)).rejects.toThrow(`deletion job ${JOB} is still running`)
  expect(f.client.deleteResearchObject).toHaveBeenCalledTimes(1)
})
it('does not treat a missing job ID, 404, permission error or failed job lookup as success', async () => {
  const f = fixture()
  f.client.deleteResearchObject.mockResolvedValue({})
  await expect(f.operation.execute(input)).rejects.toThrow('did not return a deletion job ID')
  expect(f.client.getJob).not.toHaveBeenCalled()
  for (const message of ['Not found (404)', 'Permission denied (403)']) {
    f.client.deleteResearchObject.mockRejectedValue(new Error(message))
    await expect(f.operation.execute(input)).rejects.toThrow(message)
  }
  f.client.deleteResearchObject.mockResolvedValue({ identifier: JOB })
  f.client.getJob.mockRejectedValue(new Error('Offline'))
  await expect(f.operation.execute(input)).rejects.toThrow('Offline')
})
it('sends an authenticated DELETE to the RO endpoint and preserves API errors', async () => {
  const fetchImpl = jest.fn().mockResolvedValue({ ok: true, status: 202, text: async () => JSON.stringify({ identifier: JOB }) })
  const client = new RohubClient({ baseUrl: repository.baseUrl, fetchImpl })
  await expect(client.deleteResearchObject(RO, 'token')).resolves.toEqual({ identifier: JOB })
  expect(fetchImpl).toHaveBeenCalledWith(`https://api.rohub.org/api/ros/${RO}/`, expect.objectContaining({
    method: 'DELETE', headers: { accept: 'application/json', authorization: 'Bearer token' },
  }))
  fetchImpl.mockResolvedValue({ ok: false, status: 404, text: async () => JSON.stringify({ detail: 'Not found.' }) })
  await expect(client.deleteResearchObject(RO, 'token')).rejects.toMatchObject({ status: 404 })
})
