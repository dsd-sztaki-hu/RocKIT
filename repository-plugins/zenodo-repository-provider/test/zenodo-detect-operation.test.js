// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const assert = require('node:assert/strict')
const { ZenodoDetectOperation } = require('../src/zenodo-detect-operation')

describe('ZenodoDetectOperation', () => {
  it.each([200, 401, 403])(
    'recognizes the Zenodo deposit endpoint when it returns %i',
    async status => {
      let requestedUrl
      let requestedInit
      const operation = new ZenodoDetectOperation({
        fetchImpl: async (url, init) => {
          requestedUrl = url
          requestedInit = init
          return {
            status,
            headers: { get: () => 'application/json' },
          }
        },
      })

      assert.deepEqual(await operation.execute({ baseUrl: 'https://zenodo.org/' }), {
        supported: true,
      })
      assert.equal(requestedUrl, 'https://zenodo.org/api/deposit/depositions')
      assert.equal(requestedInit.method, 'GET')
    },
  )

  it.each([200, 401, 403])('does not identify ROHub or unrelated hosts from HTTP status %i', async status => {
    const fetchImpl = jest.fn().mockResolvedValue({ status, headers: { get: () => 'text/html' } })
    const operation = new ZenodoDetectOperation({ fetchImpl })
    for (const baseUrl of ['https://www.rohub.org/', 'https://example.org', 'https://zenodo.org.example.org']) {
      expect(await operation.execute({ baseUrl })).toEqual({ supported: false })
    }
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it.each([200, 401, 403])('rejects HTML pages on Zenodo hosts with status %i', async status => {
    const operation = new ZenodoDetectOperation({
      fetchImpl: async () => ({ status, headers: { get: () => 'text/html; charset=utf-8' } }),
    })
    expect(await operation.execute({ baseUrl: 'https://zenodo.org' })).toEqual({ supported: false })
  })

  it('recognizes the Zenodo sandbox without sending credentials', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({ status: 401, headers: { get: () => 'application/json; charset=utf-8' } })
    const operation = new ZenodoDetectOperation({ fetchImpl })
    expect(await operation.execute({ baseUrl: 'https://sandbox.zenodo.org/api/' })).toEqual({ supported: true })
    expect(fetchImpl).toHaveBeenCalledWith('https://sandbox.zenodo.org/api/deposit/depositions', expect.objectContaining({
      headers: { accept: 'application/json' },
    }))
  })

  it('does not recognize a missing endpoint or an unreachable service', async () => {
    const unrelated = new ZenodoDetectOperation({
      fetchImpl: async () => ({ status: 404 }),
    })
    const unreachable = new ZenodoDetectOperation({
      fetchImpl: async () => { throw new Error('offline') },
    })

    assert.deepEqual(await unrelated.execute({ baseUrl: 'https://zenodo.org' }), {
      supported: false,
    })
    assert.deepEqual(await unreachable.execute({ baseUrl: 'https://zenodo.org' }), {
      supported: false,
    })
  })
})
