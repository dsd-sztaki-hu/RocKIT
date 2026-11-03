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

  it('reports API validation errors', async () => {
    const client = new RohubClient({
      baseUrl: 'https://api.rohub.org/api/',
      fetchImpl: jest.fn().mockResolvedValue(response(401, { detail: 'Invalid token' })),
    })

    await expect(client.whoAmI('bad-token')).rejects.toEqual(expect.any(RohubApiError))
    await expect(client.whoAmI('bad-token')).rejects.toThrow('Invalid token')
  })
})
