const { RohubApiError, RohubClient, normalizeApiBaseUrl } = require('../src/rohub-client')

const response = (status, payload, url = 'https://api.rohub.org/api/users/whoami/') => ({
  ok: status >= 200 && status < 300,
  status,
  url,
  text: async () => JSON.stringify(payload),
})

describe('RohubClient', () => {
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
