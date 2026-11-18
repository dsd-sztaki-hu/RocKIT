const { RohubApiError, RohubClient, normalizeApiBaseUrl } = require('../src/rohub-client')

const response = (status, payload, url = 'https://api.rohub.org/api/users/whoami/') => ({
  ok: status >= 200 && status < 300,
  status,
  url,
  text: async () => JSON.stringify(payload),
})

describe('RohubClient', () => {
  it('creates Research Objects and folders using authenticated JSON requests', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(response(201, { identifier: 'created-id' }))
    const client = new RohubClient({ baseUrl: 'https://api.rohub.org', fetchImpl })
    await client.createResearchObject({ title: 'Test', access_mode: 'PRIVATE' }, 'token')
    await client.createFolder('ro-id', 'data', 'parent-id', 'token')
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      'https://api.rohub.org/api/ros/', 'https://api.rohub.org/api/ros/ro-id/folders/',
    ])
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body)).toEqual({ name: 'data', parent_folder: 'parent-id' })
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ method: 'POST', headers: {
      authorization: 'Bearer token', 'content-type': 'application/json',
    } })
  })

  it('uploads one file with the multipart fields expected by ROHub', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(response(201, { identifier: 'resource-id' }))
    const fileBlob = jest.fn().mockResolvedValue(new Blob(['payload']))
    const client = new RohubClient({ baseUrl: 'https://api.rohub.org', fetchImpl, fileBlob })
    await expect(client.uploadResource('ro-id', {
      filePath: '/local/data.txt', filename: 'data.txt', folderId: 'folder-id',
    }, 'token')).resolves.toEqual({ identifier: 'resource-id' })
    expect(fileBlob).toHaveBeenCalledWith('/local/data.txt')
    const [url, init] = fetchImpl.mock.calls[0]
    expect(url).toBe('https://api.rohub.org/api/ros/ro-id/resources/')
    expect(init.headers.authorization).toBe('Bearer token')
    expect(init.headers['content-type']).toBeUndefined() // fetch supplies the multipart boundary
    expect(init.body.get('type')).toBe('File')
    expect(init.body.get('folder')).toBe('folder-id')
    expect(init.body.get('file').name).toBe('data.txt')
    expect(await init.body.get('file').text()).toBe('payload')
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
