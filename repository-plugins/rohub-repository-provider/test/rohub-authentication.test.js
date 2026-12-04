const {
  DEFAULT_CLIENT_ID,
  DEFAULT_TOKEN_URL,
  PROMPT_CREDENTIALS_COMMAND,
  RohubAuthenticationService,
  secretKey,
} = require('../src/rohub-authentication')

class MemorySecrets {
  constructor() {
    this.values = new Map()
  }
  get(key) { return Promise.resolve(this.values.get(key)) }
  store(key, value) { this.values.set(key, value); return Promise.resolve() }
  delete(key) { this.values.delete(key); return Promise.resolve() }
}

const jwt = claims => `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`
const tokenResponse = payload => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify(payload),
})
const repository = { id: 'rohub-1', baseUrl: 'https://api.rohub.org', providerId: 'rohub' }

function service({ credentials, fetchImpl, now = () => 1_000_000 } = {}) {
  const secrets = new MemorySecrets()
  const vscode = {
    commands: {
      executeCommand: jest.fn().mockResolvedValue(credentials),
    },
    workspace: {
      getConfiguration: () => ({ get: (_name, fallback) => fallback }),
    },
  }
  return {
    authentication: new RohubAuthenticationService({
      vscode,
      context: { secrets },
      fetchImpl,
      now,
    }),
    secrets,
    vscode,
  }
}

describe('RohubAuthenticationService', () => {
  it('signs in with the official public client and stores tokens, not the password', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(tokenResponse({
      access_token: jwt({ preferred_username: 'ada', name: 'Ada Researcher' }),
      refresh_token: 'refresh-token',
      token_type: 'Bearer',
      expires_in: 300,
      refresh_expires_in: 1800,
    }))
    const { authentication, secrets } = service({
      credentials: { username: 'ada@example.org', password: 'super-secret-password' },
      fetchImpl,
    })

    await expect(authentication.authenticate({ repository })).resolves.toEqual({
      authenticated: true,
      accountLabel: 'Ada Researcher',
      expirationDate: new Date(1_300_000).toISOString(),
      refreshExpirationDate: new Date(2_800_000).toISOString(),
    })

    const request = fetchImpl.mock.calls[0]
    expect(authentication.vscode.commands.executeCommand).toHaveBeenCalledWith(
      PROMPT_CREDENTIALS_COMMAND,
      expect.objectContaining({ kind: 'credentials' }),
    )
    expect(request[0]).toBe(DEFAULT_TOKEN_URL)
    expect(request[1].body).toContain(`client_id=${DEFAULT_CLIENT_ID}`)
    expect(request[1].body).toContain('grant_type=password')
    expect(request[1].body).toContain('username=ada%40example.org')
    expect(request[1].body).toContain('password=super-secret-password')
    const stored = await secrets.get(secretKey(repository.id))
    expect(stored).toContain('refresh-token')
    expect(stored).not.toContain('super-secret-password')
  })

  it('refreshes an expired access token and rotates the stored session', async () => {
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(tokenResponse({
        access_token: jwt({ preferred_username: 'ada' }),
        refresh_token: 'refresh-1',
        expires_in: 1,
        refresh_expires_in: 120,
      }))
      .mockResolvedValueOnce(tokenResponse({
        access_token: jwt({ preferred_username: 'ada' }),
        refresh_token: 'refresh-2',
        expires_in: 300,
        refresh_expires_in: 120,
      }))
    let now = 1_000_000
    const { authentication } = service({
      credentials: { username: 'ada', password: 'password' },
      fetchImpl,
      now: () => now,
    })
    await authentication.authenticate({ repository })
    now += 2_000

    await expect(authentication.status({ repository })).resolves.toEqual({
      authenticated: true,
      accountLabel: 'ada',
      expirationDate: new Date(now + 300_000).toISOString(),
      refreshExpirationDate: new Date(now + 120_000).toISOString(),
    })
    expect(fetchImpl.mock.calls[1][1].body).toContain('grant_type=refresh_token')
    expect(fetchImpl.mock.calls[1][1].body).toContain('refresh_token=refresh-1')
  })

  it('shares token renewal between concurrent status checks and uploads', async () => {
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(tokenResponse({ access_token: jwt({ preferred_username: 'ada' }),
        refresh_token: 'refresh-1', expires_in: 1, refresh_expires_in: 120 }))
      .mockResolvedValueOnce(tokenResponse({ access_token: jwt({ preferred_username: 'ada' }),
        refresh_token: 'refresh-2', expires_in: 300, refresh_expires_in: 120 }))
    let now = 1_000_000
    const { authentication } = service({ credentials: { username: 'ada', password: 'password' },
      fetchImpl, now: () => now })
    await authentication.authenticate({ repository })
    now += 2000
    const [first, second, token] = await Promise.all([
      authentication.status({ repository }), authentication.status({ repository }),
      authentication.accessToken({ repository }),
    ])
    expect(first.authenticated).toBe(true)
    expect(second.authenticated).toBe(true)
    expect(token).toBeTruthy()
    expect(fetchImpl).toHaveBeenCalledTimes(2) // sign-in plus a single refresh
  })

  it('removes the stored session on disconnect', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(tokenResponse({
      access_token: jwt({ preferred_username: 'ada' }),
      refresh_token: 'refresh-token',
      expires_in: 300,
      refresh_expires_in: 1800,
    }))
    const { authentication } = service({
      credentials: { username: 'ada', password: 'password' },
      fetchImpl,
    })
    await authentication.authenticate({ repository })
    await expect(authentication.disconnect({ repository })).resolves.toEqual({ authenticated: false })
    await expect(authentication.status({ repository })).resolves.toEqual({ authenticated: false })
  })

  it('keeps the refresh session when token renewal fails due to a temporary network error', async () => {
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(tokenResponse({
        access_token: jwt({ preferred_username: 'ada' }),
        refresh_token: 'refresh-token',
        expires_in: 1,
        refresh_expires_in: 120,
      }))
      .mockRejectedValueOnce(new Error('Temporary network failure'))
    let now = 1_000_000
    const { authentication, secrets } = service({
      credentials: { username: 'ada', password: 'password' },
      fetchImpl,
      now: () => now,
    })
    await authentication.authenticate({ repository })
    now += 2_000

    await expect(authentication.status({ repository })).rejects.toThrow('Temporary network failure')
    expect(await secrets.get(secretKey(repository.id))).toContain('refresh-token')
  })
})
