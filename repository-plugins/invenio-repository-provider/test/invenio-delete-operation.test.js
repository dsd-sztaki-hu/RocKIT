// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { InvenioDeleteOperation } = require('../src/invenio-delete-operation')
const { InvenioTargetOperation } = require('../src/invenio-target-operation')
const { InvenioClient } = require('../src/invenio-client')

describe('InvenioRDM draft deletion', () => {
  it('lists a saved draft and deletes it after checking that it is unpublished', async () => {
    const calls = []
    const vscode = {
      workspace: {
        workspaceFolders: [{ uri: 'workspace' }],
        fs: { readFile: async () => new TextEncoder().encode(JSON.stringify([{
          pid: 'abc12-def34', target: 'https://repo.example.org/uploads/abc12-def34',
          repository: 'https://repo.example.org', repositoryId: 'repo-1',
          mappingFile: 'invenio-abc12-def34-mapping.json', syncType: 'create',
          remoteState: 'draft', status: 'success', lastSuccessfulActionAt: '2026-12-09T12:00:00Z',
        }])) },
      },
      Uri: { joinPath: (base, ...parts) => [base, ...parts].join('/') },
    }
    const repository = { id: 'repo-1', baseUrl: 'https://repo.example.org', apiKey: 'secret' }
    const [target] = await new InvenioTargetOperation({ vscode }).list({ repository })
    expect(target.pid).toBe('abc12-def34')
    const remove = new InvenioDeleteOperation({
      clientFactory: () => ({
        hasPublishedRecord: async id => { calls.push(['published', id]); return false },
        getDraft: async id => { calls.push(['get', id]); return { is_published: false } },
        deleteDraft: async id => { calls.push(['delete', id]) },
      }),
    })
    await expect(remove.execute({ repository, exportTarget: target })).resolves.toEqual({
      providerId: 'invenio', remoteId: 'abc12-def34', deleted: true,
    })
    expect(calls).toEqual([
      ['published', 'abc12-def34'], ['get', 'abc12-def34'], ['delete', 'abc12-def34'],
    ])
  })

  it('does not delete a published record or an unverified draft', async () => {
    const deleteDraft = jest.fn()
    const remove = new InvenioDeleteOperation({
      clientFactory: () => ({ hasPublishedRecord: async () => true,
        getDraft: async () => ({ is_published: false }), deleteDraft }),
    })
    await expect(remove.execute({ repository: {}, exportTarget: { pid: 'abc12-def34' } }))
      .rejects.toThrow(/Only unpublished records/)
    expect(deleteDraft).not.toHaveBeenCalled()
  })

  it('distinguishes an unpublished ID from a published record through the record endpoint', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({
      ok: false, status: 404, text: async () => '{"message":"Not found"}',
    })
    const client = new InvenioClient({
      baseUrl: 'https://repo.example.org', token: 'secret', fetchImpl,
    })
    await expect(client.hasPublishedRecord('abc12-def34')).resolves.toBe(false)
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://repo.example.org/api/records/abc12-def34',
      expect.objectContaining({ method: 'GET' }),
    )
  })
})
