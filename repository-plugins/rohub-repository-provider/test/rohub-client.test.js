const { RohubApiError, RohubClient, normalizeApiBaseUrl } = require('../src/rohub-client')

const response = (status, payload, url = 'https://api.rohub.org/api/users/whoami/') => ({
  ok: status >= 200 && status < 300,
  status,
  url,
  text: async () => JSON.stringify(payload),
})

describe('RohubClient', () => {
  it('lists the owner’s ROs across all pages without dropping the owner filter', async () => {
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(response(200, { results: [{ identifier: 'old' }], next: '?page=2' }))
      .mockResolvedValueOnce(response(200, { results: [{ identifier: 'new' }], next: null }))
    const client = new RohubClient({ baseUrl: 'https://api.rohub.org', fetchImpl })
    await expect(client.listResearchObjects('ada@example.org', 'token')).resolves.toEqual([
      { identifier: 'old' }, { identifier: 'new' },
    ])
    for (const [url, init] of fetchImpl.mock.calls) {
      expect(new URL(url).searchParams.get('owner')).toBe('ada@example.org')
      expect(init.headers.authorization).toBe('Bearer token')
    }
    expect(new URL(fetchImpl.mock.calls[1][0]).searchParams.get('page')).toBe('2')
  })

  it('rejects off-server pagination links without sending the token to them', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(response(200, {
      results: [], next: 'https://other.example/api/search/ros/',
    }))
    const client = new RohubClient({ baseUrl: 'https://api.rohub.org', fetchImpl })
    await expect(client.listResearchObjects('ada', 'token')).rejects.toThrow('unexpected pagination URL')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('fails rather than returning a partial baseline when pagination exceeds its limit', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(response(200, { results: [], next: '?page=2' }))
    const client = new RohubClient({ baseUrl: 'https://api.rohub.org', fetchImpl })
    await expect(client.listResearchObjects('ada', 'token', { maxPages: 1 })).rejects.toThrow('exceeded its limit')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('uploads a single ZIP to the crate import endpoint and looks up the returned job', async () => {
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(response(202, { identifier: 'job-id' }))
      .mockResolvedValueOnce(response(200, { status: 'SUCCESS', output: { ro: 'ro-id' } }))
    const fileBlob = jest.fn().mockResolvedValue(new Blob(['zip bytes'], { type: 'application/zip' }))
    const client = new RohubClient({ baseUrl: 'https://api.rohub.org', fetchImpl, fileBlob })
    await expect(client.uploadCrate('/temporary/ro-crate.zip', 'token')).resolves.toEqual({ identifier: 'job-id' })
    expect(fileBlob).toHaveBeenCalledWith('/temporary/ro-crate.zip', { type: 'application/zip' })
    const [url, init] = fetchImpl.mock.calls[0]
    expect(url).toBe('https://api.rohub.org/api/ros/upload/')
    expect(init.method).toBe('POST')
    expect(init.headers.authorization).toBe('Bearer token')
    expect(init.headers['content-type']).toBeUndefined()
    expect(Array.from(init.body.keys())).toEqual(['file'])
    expect(init.body.get('file').name).toBe('ro-crate.zip')
    expect(await init.body.get('file').text()).toBe('zip bytes')
    await expect(client.getJob('job-id', 'refreshed-token')).resolves.toMatchObject({ status: 'SUCCESS' })
    expect(fetchImpl.mock.calls[1]).toEqual(['https://api.rohub.org/api/jobs/job-id/', expect.objectContaining({
      method: 'GET', headers: expect.objectContaining({ authorization: 'Bearer refreshed-token' }),
    })])
  })

  it('normalizes the production host and validates the current user', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(response(200, { username: 'ada' }))
    const client = new RohubClient({ baseUrl: 'https://api.rohub.org', fetchImpl })

    await expect(client.whoAmI('access-token')).resolves.toEqual({ username: 'ada' })
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.rohub.org/api/users/whoami/',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ authorization: 'Bearer access-token' }),
      }),
    )
  })

  it('preserves an explicit API path', () => {
    expect(normalizeApiBaseUrl('https://api.rohub.org/api/')).toBe('https://api.rohub.org/api/')
  })

  it('maps the standard ROHub portal URL to the API host', () => {
    expect(normalizeApiBaseUrl('https://www.rohub.org/'))
      .toBe('https://api.rohub.org/api/')
    expect(normalizeApiBaseUrl('https://rohub.org'))
      .toBe('https://api.rohub.org/api/')
  })

  it('rejects a portal HTML response during connection validation', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      url: 'https://www.rohub.org/api/users/whoami/',
      text: async () => '<!doctype html>',
    })
    const client = new RohubClient({ baseUrl: 'https://custom.example/api/', fetchImpl })

    await expect(client.whoAmI('access-token'))
      .rejects.toThrow('validation returned an invalid response')
  })

  it('loads Research Object details and RO-Crate metadata with the access token', async () => {
    const crate = { '@graph': [{ '@id': './', '@type': 'Dataset' }] }
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(response(200, { identifier: 'ro-id' }))
      .mockResolvedValueOnce(response(200, crate))
    const client = new RohubClient({ baseUrl: 'https://api.rohub.org', fetchImpl })

    await expect(client.getResearchObject('ro-id', 'access-token'))
      .resolves.toEqual({ identifier: 'ro-id' })
    await expect(client.downloadCrateMetadata('ro-id', 'access-token'))
      .resolves.toEqual(crate)
    expect(fetchImpl.mock.calls).toEqual([
      [
        'https://api.rohub.org/api/ros/ro-id/',
        expect.objectContaining({
          headers: {
            accept: 'application/json',
            authorization: 'Bearer access-token',
          },
        }),
      ],
      [
        'https://api.rohub.org/api/ros/ro-id/crate/download/',
        expect.objectContaining({
          headers: {
            accept: 'application/ld+json',
            authorization: 'Bearer access-token',
          },
        }),
      ],
    ])
  })

  it('reports API validation errors', async () => {
    const client = new RohubClient({
      baseUrl: 'https://api.rohub.org/api/',
      fetchImpl: jest.fn().mockResolvedValue(response(401, { detail: 'Invalid token' })),
    })

    await expect(client.whoAmI('bad-token')).rejects.toEqual(expect.any(RohubApiError))
    await expect(client.whoAmI('bad-token')).rejects.toThrow('Invalid token')
  })
})
