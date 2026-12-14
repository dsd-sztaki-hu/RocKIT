// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { InvenioClient } = require('../src/invenio-client')
const { InvenioDetectOperation } = require('../src/invenio-detect-operation')
const { InvenioValidateOperation } = require('../src/invenio-validate-operation')

describe('InvenioRDM connection', () => {
  it('validates a token using the authenticated user records API, including an empty account', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ hits: { hits: [], total: 0 }, links: {} }),
    })
    const operation = new InvenioValidateOperation({
      clientFactory: repository => new InvenioClient({
        baseUrl: repository.baseUrl, token: repository.apiKey, fetchImpl,
      }),
    })
    await expect(operation.execute({ repository: {
      baseUrl: 'https://repo.example.org/api/', apiKey: 'secret',
    } })).resolves.toEqual({ providerId: 'invenio', valid: true, userName: 'InvenioRDM' })
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://repo.example.org/api/user/records?size=1',
      expect.objectContaining({
        method: 'GET', redirect: 'error',
        headers: { accept: 'application/json', authorization: 'Bearer secret' },
      }),
    )
  })

  it('rejects unauthorized and unrelated server responses', async () => {
    const unauthorized = new InvenioClient({
      baseUrl: 'https://repo.example.org', token: 'bad',
      fetchImpl: async () => ({ ok: false, status: 401 }),
    })
    await expect(unauthorized.listUserRecords()).rejects.toThrow(/HTTP 401/)
    const unrelated = new InvenioClient({
      baseUrl: 'https://repo.example.org', token: 'secret',
      fetchImpl: async () => ({ ok: true, json: async () => ({ message: 'hello' }) }),
    })
    await expect(unrelated.listUserRecords()).rejects.toThrow(/did not return an InvenioRDM/)
  })

  it('detects an InvenioRDM API response without credentials and leaves Zenodo to its provider', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({
      ok: true, headers: { get: () => 'application/json' },
      json: async () => ({ hits: { hits: [] }, links: {} }),
    })
    const detect = new InvenioDetectOperation({ fetchImpl })
    await expect(detect.execute({ baseUrl: 'https://repo.example.org' })).resolves.toEqual({ supported: true })
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://repo.example.org/api/records?size=1',
      expect.objectContaining({ headers: { accept: 'application/json' } }),
    )
    await expect(detect.execute({ baseUrl: 'https://zenodo.org' })).resolves.toEqual({ supported: false })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('registers connection, draft export, update, sync, import, link, and delete operations', async () => {
    const commands = new Map()
    const vscode = {
      commands: {
        registerCommand: jest.fn((name, handler) => {
          commands.set(name, handler)
          return { dispose() {} }
        }),
        executeCommand: jest.fn(),
      },
    }
    jest.doMock('vscode', () => vscode, { virtual: true })
    const extension = require('../extension')
    await extension.activate({ extension: { id: 'SZTAKI-DSD.invenio-repository-provider' }, subscriptions: [] })
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
      'rockit.repositories.registerProvider',
      expect.objectContaining({
        id: 'invenio', displayName: 'InvenioRDM',
        operations: {
          detect: 'rockit.invenio.detect', validate: 'rockit.invenio.validate',
          create: 'rockit.invenio.create', update: 'rockit.invenio.update',
          sync: 'rockit.invenio.sync',
          import: 'rockit.invenio.import', link: 'rockit.invenio.link',
          delete: 'rockit.invenio.delete',
          listTargets: 'rockit.invenio.listTargets', createOptions: 'rockit.invenio.createOptions',
        },
        connection: { authentication: 'apiKey', requiresApiKey: true },
      }),
    )
    expect(commands.has('rockit.invenio.validate')).toBe(true)
    expect(commands.has('rockit.invenio.create')).toBe(true)
    expect(commands.has('rockit.invenio.update')).toBe(true)
    expect(commands.has('rockit.invenio.sync')).toBe(true)
    expect(commands.has('rockit.invenio.import')).toBe(true)
    expect(commands.has('rockit.invenio.link')).toBe(true)
    expect(commands.has('rockit.invenio.delete')).toBe(true)
    const listResourceTypes = jest.spyOn(InvenioClient.prototype, 'listResourceTypes').mockResolvedValue([
      { id: 'dataset', title: { en: 'Dataset' } },
    ])
    const options = await commands.get('rockit.invenio.createOptions')({ repository: {
      baseUrl: 'https://repo.example.org', apiKey: 'secret',
    } })
    expect(options.fields.map(field => field.id)).toEqual([
      'title', 'publicationDate', 'resourceTypeId', 'creatorsText', 'description',
      'licenseId', 'accessRight', 'embargoUntil',
    ])
    expect(options.fields.every(field => field.defaultValue === undefined)).toBe(true)
    expect(options.fields.find(field => field.id === 'resourceTypeId')).toEqual(expect.objectContaining({
      label: 'Resource type', type: 'select', required: true, searchable: true,
      options: [{ value: 'dataset', label: 'Dataset (dataset)' }],
    }))
    expect(listResourceTypes).toHaveBeenCalledTimes(1)
    listResourceTypes.mockRestore()
    jest.dontMock('vscode')
  })
})
