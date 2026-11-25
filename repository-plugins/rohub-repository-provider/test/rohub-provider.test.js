const {
  CREATE_COMMAND,
  CREATE_OPTIONS_COMMAND,
  UPDATE_COMMAND,
  SYNC_COMMAND,
  DELETE_COMMAND,
  AUTHENTICATE_COMMAND,
  AUTHENTICATION_STATUS_COMMAND,
  DISCONNECT_COMMAND,
  LINK_COMMAND,
  LIST_TARGETS_COMMAND,
  VALIDATE_COMMAND,
  activateRohubProvider,
  deactivateRohubProvider,
} = require('../src/rohub-provider')

function vscodeHarness() {
  const commands = new Map()
  const executions = []
  return {
    vscode: {
      commands: {
        registerCommand: (id, callback) => {
          commands.set(id, callback)
          return { dispose: jest.fn() }
        },
        executeCommand: async (...args) => { executions.push(args) },
      },
    },
    commands,
    executions,
  }
}

describe('ROHub provider', () => {
  afterEach(async () => {
    const { vscode } = vscodeHarness()
    await deactivateRohubProvider(vscode)
  })

  it('registers provider-managed authentication and validates through whoami', async () => {
    const { vscode, commands, executions } = vscodeHarness()
    const authenticationService = {
      authenticate: jest.fn().mockResolvedValue({ authenticated: true }),
      status: jest.fn().mockResolvedValue({
        authenticated: true,
        accountLabel: 'Ada Researcher',
        expirationDate: '2026-11-03T12:00:00.000Z',
      }),
      disconnect: jest.fn().mockResolvedValue({ authenticated: false }),
      accessToken: jest.fn().mockResolvedValue('access-token'),
    }
    const whoAmI = jest.fn().mockResolvedValue({ username: 'ada' })
    const listResearchAreas = jest.fn().mockResolvedValue([
      { name: 'Physics' }, { name: 'Biology' }, { name: 'Physics' },
    ])
    const context = {
      extension: { id: 'SZTAKI-DSD.rohub-repository-provider' },
      subscriptions: [],
    }

    await activateRohubProvider(vscode, context, {
      authenticationService,
      clientFactory: () => ({ whoAmI, listResearchAreas }),
    })

    expect(executions).toEqual([[
      'rockit.repositories.registerProvider',
      expect.objectContaining({
        id: 'rohub',
        operations: {
          authenticate: AUTHENTICATE_COMMAND,
          authenticationStatus: AUTHENTICATION_STATUS_COMMAND,
          disconnect: DISCONNECT_COMMAND,
          createOptions: CREATE_OPTIONS_COMMAND,
          create: CREATE_COMMAND,
          update: UPDATE_COMMAND,
          sync: SYNC_COMMAND,
          delete: DELETE_COMMAND,
          link: LINK_COMMAND,
          listTargets: LIST_TARGETS_COMMAND,
          validate: VALIDATE_COMMAND,
        },
        connection: expect.objectContaining({ authentication: 'provider' }),
      }),
    ]])

    const input = { repository: { id: 'rohub-1', baseUrl: 'https://api.rohub.org' } }
    await expect(commands.get(VALIDATE_COMMAND)(input)).resolves.toEqual({
      valid: true,
      userName: 'ada',
      accountLabel: 'Ada Researcher',
      expirationDate: '2026-11-03T12:00:00.000Z',
    })
    expect(whoAmI).toHaveBeenCalledWith('access-token')

    await expect(commands.get(CREATE_OPTIONS_COMMAND)(input)).resolves.toEqual({ fields: [
      expect.objectContaining({ id: 'accessMode', type: 'select', defaultValue: 'PUBLIC' }),
      expect.objectContaining({ id: 'researchAreas', type: 'multiselect', options: [
        { value: 'Biology', label: 'Biology' },
        { value: 'Physics', label: 'Physics' },
      ] }),
    ] })
    expect(listResearchAreas).toHaveBeenCalledWith('access-token')
  })
})
