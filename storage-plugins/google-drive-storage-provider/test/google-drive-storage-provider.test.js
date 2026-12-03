// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

jest.mock('../src/google-drive-oauth-config', () => ({
  resolveGoogleDriveOAuthConfig: () => ({
    build: 'development',
    clientType: 'desktop',
    clientId: '12345-development.apps.googleusercontent.com',
  }),
}))

jest.mock(
  'vscode',
  () => {
    const state = {
      commands: new Map(),
      executions: [],
      fileSystemRegistration: undefined,
      executeImplementation: undefined,
    }
    class EventEmitter {
      constructor() {
        this.event = () => ({ dispose() {} })
        this.disposed = false
      }

      dispose() {
        this.disposed = true
      }
    }
    return {
      __state: state,
      ExtensionMode: { Development: 1, Production: 2 },
      EventEmitter,
      FileSystemError: {
        Unavailable: (message) =>
          Object.assign(new Error(message), { code: 'Unavailable' }),
      },
      commands: {
        registerCommand: (id, handler) => {
          state.commands.set(id, handler)
          let disposed = false
          return {
            dispose() {
              if (!disposed) {
                disposed = true
                state.commands.delete(id)
              }
            },
          }
        },
        executeCommand: async (...args) => {
          state.executions.push(args)
          return state.executeImplementation?.(...args)
        },
      },
      env: {
        openExternal: jest.fn(async () => true),
      },
      Uri: {
        parse: (value) => {
          const parsed = new URL(value)
          return {
            scheme: parsed.protocol.slice(0, -1),
            authority: parsed.host,
            path: decodeURIComponent(parsed.pathname),
            toString: () => value,
          }
        },
      },
      workspace: {
        registerFileSystemProvider: (scheme, provider, options) => {
          const registration = {
            scheme,
            provider,
            options,
            disposed: false,
            dispose() {
              registration.disposed = true
            },
          }
          state.fileSystemRegistration = registration
          return registration
        },
      },
    }
  },
  { virtual: true },
)

const vscode = require('vscode')
const extension = require('../extension')
const { GoogleDriveApiError } = require('../src/google-drive-api-client')
const {
  CONNECTION_METADATA_KEY,
  EXTENSION_ID,
  FILE_SYSTEM_SCHEME,
  HOST_COMMANDS,
  HOST_UI_COMMANDS,
  MENU_COMMANDS,
  OPERATION_COMMANDS,
  PROVIDER_ID,
  PROVIDER_REGISTRATION,
  PROTOCOL_VERSION,
  UI_COMMANDS,
  activateGoogleDriveStorageProvider,
  getActiveGoogleDriveStorageProvider,
  getGoogleDriveBackgroundSignal,
  getGoogleDriveProviderComponents,
  createScopedStorageContext,
  restoreConnectionMetadata,
} = require('../src/google-drive-storage-provider')

function createContext(connectionMetadata) {
  const state = new Map()
  if (connectionMetadata !== undefined) {
    state.set(CONNECTION_METADATA_KEY, connectionMetadata)
  }
  let secret
  return {
    extension: { id: EXTENSION_ID },
    extensionMode: vscode.ExtensionMode.Development,
    subscriptions: [],
    globalState: {
      get: jest.fn((key) => state.get(key)),
      update: jest.fn(async (key, value) => {
        state.set(key, value)
      }),
    },
    secrets: {
      get: jest.fn(async () => secret),
      store: jest.fn(async (_key, value) => {
        secret = value
      }),
      delete: jest.fn(async () => {
        secret = undefined
      }),
    },
  }
}

async function activateExtension(context) {
  const api = await extension.activate(context)
  await api.ready
  return api
}

describe('Google Drive storage provider lifecycle', () => {
  test('keeps tokens and change cursors in separate instance namespaces', async () => {
    const secrets = new Map()
    const state = new Map()
    const context = {
      secrets: {
        get: async (key) => secrets.get(key),
        store: async (key, value) => { secrets.set(key, value) },
        delete: async (key) => { secrets.delete(key) },
      },
      globalState: {
        get: (key) => state.get(key),
        update: async (key, value) => { state.set(key, value) },
      },
    }
    const first = createScopedStorageContext(context, 'user-one')
    const second = createScopedStorageContext(context, 'user-two')
    await first.secrets.store('tokens', 'first-token')
    await second.secrets.store('tokens', 'second-token')
    await first.globalState.update('cursor', 'first-cursor')
    await second.globalState.update('cursor', 'second-cursor')

    assert.equal(await first.secrets.get('tokens'), 'first-token')
    assert.equal(await second.secrets.get('tokens'), 'second-token')
    assert.equal(first.globalState.get('cursor'), 'first-cursor')
    assert.equal(second.globalState.get('cursor'), 'second-cursor')
    assert.equal(secrets.has('tokens'), false)
    assert.equal(state.has('cursor'), false)
  })

  beforeEach(() => {
    vscode.__state.commands.clear()
    vscode.__state.executions.length = 0
    vscode.__state.fileSystemRegistration = undefined
    vscode.__state.executeImplementation = undefined
  })

  afterEach(async () => {
    await extension.deactivate()
    jest.restoreAllMocks()
  })

  test('registers the filesystem, commands, descriptor, and restored account status', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(1_794_412_800_000)
    const connectionMetadata = {
      accountId: 'account-1',
      displayName: 'Test Account',
      lastConnectedAt: 1_794_326_400_000,
    }
    const context = createContext(connectionMetadata)

    const api = await activateExtension(context)

    assert.deepEqual(api, {
      extensionId: EXTENSION_ID,
      providerId: PROVIDER_ID,
      scheme: FILE_SYSTEM_SCHEME,
      protocolVersion: PROTOCOL_VERSION,
      operationCommands: OPERATION_COMMANDS,
      connectionMetadata,
      oauthConfig: api.oauthConfig,
    })
    assert.equal(api.oauthConfig.build, 'development')
    assert.match(api.oauthConfig.clientId, /\.apps\.googleusercontent\.com$/)
    assert.equal(api.oauthConfig.clientSecret, undefined)
    assert.equal(getActiveGoogleDriveStorageProvider(), api)
    const components = getGoogleDriveProviderComponents()
    assert.equal(components.fileSystemProvider.apiClient, components.apiClient)
    assert.equal(components.changeSource.apiClient, components.apiClient)
    assert.equal(components.apiClient.oauthClient, components.oauthClient)
    assert.equal(
      components.synchronizationService.fileSystemProvider,
      components.fileSystemProvider,
    )
    assert.equal(components.rootSelector.apiClient, components.apiClient)
    assert.equal(vscode.__state.fileSystemRegistration.scheme, FILE_SYSTEM_SCHEME)
    assert.deepEqual(vscode.__state.fileSystemRegistration.options, {
      isCaseSensitive: true,
    })
    assert.deepEqual(
      [...vscode.__state.commands.keys()],
      [
        ...Object.values(OPERATION_COMMANDS),
        ...Object.values(UI_COMMANDS),
        ...Object.values(MENU_COMMANDS),
      ],
    )
    assert.deepEqual(vscode.__state.executions, [
      [HOST_COMMANDS.registerProvider, { provider: PROVIDER_REGISTRATION }],
      [
        HOST_COMMANDS.reportConnectionStatus,
        {
          providerId: PROVIDER_ID,
          status: {
            state: 'disconnected',
            account: { id: 'account-1', displayName: 'Test Account' },
            checkedAt: 1_794_412_800_000,
          },
        },
      ],
    ])
    assert.equal(context.subscriptions.length, 21)

    assert.deepEqual(
      await vscode.__state.commands.get(OPERATION_COMMANDS.getConnectionStatus)({}),
      {
        ok: true,
        value: {
          state: 'disconnected',
          account: { id: 'account-1', displayName: 'Test Account' },
          checkedAt: 1_794_412_800_000,
        },
      },
    )
    assert.deepEqual(
      await vscode.__state.commands.get(OPERATION_COMMANDS.selectRoot)({
        purpose: 'workspace',
      }),
      {
        ok: false,
        error: {
          type: 'remote-storage-provider-error',
          code: 'authentication-required',
          message: 'Connect Google Drive before choosing a location.',
          providerId: PROVIDER_ID,
          operation: 'selectRoot',
          retryable: false,
        },
      },
    )
  })

  test('unregisters the provider and disposes commands, filesystem, and background work', async () => {
    const context = createContext()
    await activateExtension(context)
    const backgroundSignal = getGoogleDriveBackgroundSignal()
    const fileSystemRegistration = vscode.__state.fileSystemRegistration
    const fileSystemProvider = fileSystemRegistration.provider

    await extension.deactivate()

    assert.deepEqual(vscode.__state.executions.at(-1), [
      HOST_COMMANDS.unregisterProvider,
      { providerId: PROVIDER_ID, extensionId: EXTENSION_ID },
    ])
    assert.equal(vscode.__state.commands.size, 0)
    assert.equal(fileSystemRegistration.disposed, true)
    assert.equal(fileSystemProvider.changeEmitter.disposed, true)
    assert.equal(backgroundSignal.aborted, true)
    assert.equal(getActiveGoogleDriveStorageProvider(), undefined)
    assert.equal(getGoogleDriveProviderComponents(), undefined)
  })

  test('can be disabled and re-enabled without losing persisted account metadata', async () => {
    const connectionMetadata = {
      accountId: 'account-1',
      displayName: 'Test Account',
      lastConnectedAt: 1_794_326_400_000,
    }
    const context = createContext(connectionMetadata)
    const first = await activateExtension(context)
    const firstFileSystemRegistration = vscode.__state.fileSystemRegistration

    await extension.deactivate()
    const second = await activateExtension(context)

    assert.notEqual(vscode.__state.fileSystemRegistration, firstFileSystemRegistration)
    assert.equal(firstFileSystemRegistration.disposed, true)
    assert.deepEqual(second.connectionMetadata, connectionMetadata)
    assert.deepEqual(first.connectionMetadata, second.connectionMetadata)
    assert.equal(getActiveGoogleDriveStorageProvider(), second)
    assert.deepEqual(
      vscode.__state.executions
        .filter(([commandId]) =>
          [HOST_COMMANDS.registerProvider, HOST_COMMANDS.unregisterProvider].includes(
            commandId,
          ),
        )
        .map(([commandId]) => commandId),
      [
        HOST_COMMANDS.registerProvider,
        HOST_COMMANDS.unregisterProvider,
        HOST_COMMANDS.registerProvider,
      ],
    )
  })

  test('keeps Drive command aliases in the plugin and delegates generic UI work to core', async () => {
    await activateExtension(createContext())
    vscode.__state.executions.length = 0

    for (const commandId of Object.values(UI_COMMANDS)) {
      await vscode.__state.commands.get(commandId)()
    }

    assert.deepEqual(vscode.__state.executions, [
      [HOST_UI_COMMANDS.openRoot, { providerId: PROVIDER_ID, purpose: 'workspace' }],
      [HOST_UI_COMMANDS.openRoot, { providerId: PROVIDER_ID, purpose: 'data-source' }],
      [
        HOST_UI_COMMANDS.openRoot,
        {
          providerId: PROVIDER_ID,
          purpose: 'workspace',
          forceAccountSelection: true,
        },
      ],
      [HOST_UI_COMMANDS.disconnectProvider, { providerId: PROVIDER_ID }],
      [HOST_UI_COMMANDS.reconnectProvider, { providerId: PROVIDER_ID }],
      [HOST_UI_COMMANDS.refreshProvider, { providerId: PROVIDER_ID }],
    ])
  })

  test('routes discoverable menu entries through the generic host command', async () => {
    await activateExtension(createContext())
    vscode.__state.executions.length = 0

    for (const commandId of Object.values(MENU_COMMANDS)) {
      await vscode.__state.commands.get(commandId)()
    }

    assert.deepEqual(vscode.__state.executions, [
      [HOST_UI_COMMANDS.openRoot, { providerId: PROVIDER_ID, purpose: 'workspace' }],
      [HOST_UI_COMMANDS.openRoot, { providerId: PROVIDER_ID, purpose: 'data-source' }],
    ])
  })

  test('routes OAuth commands through the plugin client and reports status', async () => {
    const oauthClient = {
      now: () => 1_794_412_800_000,
      connect: jest.fn(async () => ({
        state: 'connected',
        checkedAt: 1_794_412_800_000,
      })),
      disconnect: jest.fn(async () => ({
        state: 'disconnected',
        checkedAt: 1_794_412_800_000,
      })),
      getConnectionStatus: jest.fn(async () => ({
        state: 'disconnected',
        checkedAt: 1_794_412_800_000,
      })),
      dispose: jest.fn(),
    }
    await activateGoogleDriveStorageProvider(vscode, createContext(), {
      oauthClient,
      oauthConfig: { build: 'development', clientId: 'test-client' },
      registerWithHostInline: true,
    })
    vscode.__state.executions.length = 0

    assert.deepEqual(
      await vscode.__state.commands.get(OPERATION_COMMANDS.connect)({
        forceAccountSelection: true,
      }),
      {
        ok: true,
        value: { state: 'connected', checkedAt: 1_794_412_800_000 },
      },
    )
    assert.deepEqual(
      await vscode.__state.commands.get(OPERATION_COMMANDS.disconnect)({}),
      {
        ok: true,
        value: { state: 'disconnected', checkedAt: 1_794_412_800_000 },
      },
    )
    assert.equal(oauthClient.connect.mock.calls.length, 1)
    assert.equal(oauthClient.connect.mock.calls[0][0], true)
    assert.equal(oauthClient.disconnect.mock.calls.length, 1)
    assert.deepEqual(vscode.__state.executions, [
      [
        HOST_COMMANDS.reportConnectionStatus,
        {
          providerId: PROVIDER_ID,
          status: { state: 'connected', checkedAt: 1_794_412_800_000 },
        },
      ],
      [
        HOST_COMMANDS.reportConnectionStatus,
        {
          providerId: PROVIDER_ID,
          status: { state: 'disconnected', checkedAt: 1_794_412_800_000 },
        },
      ],
    ])
  })

  test('routes synchronization commands and serializes provider errors', async () => {
    const oauthClient = {
      now: () => 1_794_412_800_000,
      getConnectionStatus: jest.fn(async () => ({
        state: 'connected',
        checkedAt: 1_794_412_800_000,
      })),
      dispose: jest.fn(),
    }
    const identity = {
      providerId: PROVIDER_ID,
      rootId: 'root-1',
      fileId: 'file-1',
      revision: 'drive:revision-1',
      path: '/file.txt',
    }
    const synchronizationService = {
      resolveResource: jest
        .fn()
        .mockResolvedValueOnce({
          identity,
          kind: 'file',
          name: 'file.txt',
          size: 4,
        })
        .mockRejectedValueOnce(
          new GoogleDriveApiError('permission-denied', 'Access denied.', {
            retryable: false,
            details: { googleReasons: ['appNotAuthorizedToFile'] },
          }),
        ),
      getChanges: jest.fn(async () => ({
        changes: [],
        nextCursor: 'gdrive:cursor-1',
        checkedAt: 1_794_412_800_000,
      })),
      exportRootState: jest.fn((root) => ({ version: 1, root })),
      restoreRootState: jest.fn(() => true),
      writeFile: jest.fn(async () => ({ identity })),
    }
    await activateGoogleDriveStorageProvider(vscode, createContext(), {
      oauthClient,
      oauthConfig: { build: 'development', clientId: 'test-client' },
      registerWithHostInline: true,
      synchronizationService,
    })

    const resolveInput = {
      root: { providerId: PROVIDER_ID, rootId: 'root-1' },
      fileId: 'file-1',
    }
    assert.deepEqual(
      await vscode.__state.commands.get(OPERATION_COMMANDS.resolveResource)(resolveInput),
      {
        ok: true,
        value: {
          identity,
          kind: 'file',
          name: 'file.txt',
          size: 4,
        },
      },
    )
    assert.equal(
      (
        await vscode.__state.commands.get(OPERATION_COMMANDS.getChanges)({
          root: resolveInput.root,
        })
      ).ok,
      true,
    )
    assert.deepEqual(
      await vscode.__state.commands.get(OPERATION_COMMANDS.writeFile)({
        resource: { ...resolveInput.root, fileId: 'file-1' },
        expectedRevision: identity.revision,
        contentBase64: 'dGVzdA==',
      }),
      { ok: true, value: { identity } },
    )
    assert.deepEqual(
      await vscode.__state.commands.get(OPERATION_COMMANDS.resolveResource)(resolveInput),
      {
        ok: false,
        error: {
          type: 'remote-storage-provider-error',
          code: 'permission-denied',
          message: 'Access denied.',
          providerId: PROVIDER_ID,
          operation: 'resolveResource',
          retryable: false,
          details: { googleReasons: ['appNotAuthorizedToFile'] },
        },
      },
    )
  })

  test('routes folder selection and immediate refresh through plugin-owned services', async () => {
    const status = {
      state: 'connected',
      account: { id: 'account-1' },
      checkedAt: 1_794_412_800_000,
    }
    const oauthClient = {
      now: () => 1_794_412_800_000,
      getConnectionStatus: jest.fn(async () => status),
      dispose: jest.fn(),
    }
    const selected = {
      cancelled: false,
      root: {
        providerId: PROVIDER_ID,
        accountId: 'account-1',
        rootId: 'root-1',
        name: 'Workspace',
        uri: 'gdrive://drive/root-1/Workspace',
      },
    }
    const rootSelector = { selectRoot: jest.fn(async () => selected) }
    const changeMonitor = {
      start: jest.fn(),
      dispose: jest.fn(),
      getChanges: jest.fn(),
      refreshRoots: jest.fn(async () => undefined),
    }
    await activateGoogleDriveStorageProvider(vscode, createContext(), {
      oauthClient,
      oauthConfig: { build: 'development', clientId: 'test-client' },
      registerWithHostInline: true,
      rootSelector,
      changeMonitor,
    })
    vscode.__state.executions.length = 0

    await expect(
      vscode.__state.commands.get(OPERATION_COMMANDS.selectRoot)({
        purpose: 'workspace',
      }),
    ).resolves.toEqual({ ok: true, value: selected })
    await expect(
      vscode.__state.commands.get(OPERATION_COMMANDS.refresh)({
        uris: ['gdrive://drive/root-1/Workspace'],
      }),
    ).resolves.toEqual({
      ok: true,
      value: { status, checkedAt: 1_794_412_800_000 },
    })
    expect(changeMonitor.refreshRoots).toHaveBeenCalledWith([
      { providerId: PROVIDER_ID, rootId: 'root-1' },
    ])
    expect(vscode.__state.executions).toEqual([
      [HOST_COMMANDS.reportConnectionStatus, { providerId: PROVIDER_ID, status }],
    ])
  })

  test('rolls back every registration if host registration does not complete', async () => {
    const context = createContext()
    vscode.__state.executeImplementation = (commandId) => {
      if (commandId === HOST_COMMANDS.reportConnectionStatus) {
        throw new Error('Host rejected connection status.')
      }
      return undefined
    }

    const api = await extension.activate(context)
    await assert.rejects(api.ready, /rejected connection status/)

    assert.deepEqual(
      vscode.__state.executions.map(([commandId]) => commandId),
      [
        HOST_COMMANDS.registerProvider,
        HOST_COMMANDS.reportConnectionStatus,
        HOST_COMMANDS.unregisterProvider,
      ],
    )
    assert.equal(vscode.__state.commands.size, 0)
    assert.equal(vscode.__state.fileSystemRegistration.disposed, true)
    assert.equal(context.subscriptions.length, 0)
    assert.equal(getActiveGoogleDriveStorageProvider(), undefined)
  })

  test('registers the Drive-backed filesystem adapter', async () => {
    await activateExtension(createContext())
    const provider = vscode.__state.fileSystemRegistration.provider

    assert.equal(typeof provider.onDidChangeFile, 'function')
    const watcher = provider.watch(
      {
        scheme: 'gdrive',
        authority: 'drive',
        path: '/root-1/Workspace',
        toString: () => 'gdrive://drive/root-1/Workspace',
      },
      { recursive: true },
    )
    assert.equal(provider.watchers.size, 1)
    watcher.dispose()
    assert.equal(provider.watchers.size, 0)
    for (const operation of [
      'stat',
      'readDirectory',
      'createDirectory',
      'readFile',
      'writeFile',
      'delete',
      'rename',
    ]) {
      assert.equal(typeof provider[operation], 'function')
    }
    assert.equal(provider.apiClient, getGoogleDriveProviderComponents().apiClient)
  })

  test('ignores malformed persisted connection metadata', () => {
    assert.equal(
      restoreConnectionMetadata({ get: () => ({ displayName: 'Missing account' }) }),
      undefined,
    )
    assert.deepEqual(
      restoreConnectionMetadata({
        get: () => ({
          accountId: ' account-1 ',
          displayName: ' Test Account ',
          lastConnectedAt: Number.NaN,
        }),
      }),
      { accountId: 'account-1', displayName: 'Test Account' },
    )
  })

  test('rejects activation under an unexpected extension identity', async () => {
    await assert.rejects(
      extension.activate({
        extension: { id: 'example.wrong-extension' },
        subscriptions: [],
      }),
      /expected extension id/,
    )
  })

  test('declares startup, gdrive filesystem, and Drive command activation events', () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8'),
    )

    assert.equal(`${manifest.publisher}.${manifest.name}`.toLowerCase(), EXTENSION_ID)
    assert.equal(manifest.main, './extension.js')
    assert.deepEqual(manifest.extensionKind, ['workspace'])
    assert.ok(manifest.activationEvents.includes('onStartupFinished'))
    assert.ok(manifest.activationEvents.includes(`onFileSystem:${FILE_SYSTEM_SCHEME}`))
    for (const commandId of Object.values(OPERATION_COMMANDS)) {
      assert.ok(manifest.activationEvents.includes(`onCommand:${commandId}`))
    }
    for (const commandId of [
      'data-sources.open.google-drive-folder',
      'data-sources.add.google-drive-folder',
      'data-sources.google-drive.switch-account',
      'data-sources.google-drive.disconnect',
      'data-sources.google-drive.reconnect',
      'data-sources.google-drive.refresh',
      ...Object.values(MENU_COMMANDS),
    ]) {
      assert.ok(manifest.activationEvents.includes(`onCommand:${commandId}`))
    }
    assert.deepEqual(manifest.contributes.menus['rockit.remoteStorage.openFromRemote'], [
      {
        command: MENU_COMMANDS.openRoot,
        group: 'navigation@10',
      },
    ])
    assert.deepEqual(manifest.contributes.menus['rockit.dataSources.add'], [
      {
        command: MENU_COMMANDS.addRoot,
        group: 'navigation@10',
      },
    ])
    assert.deepEqual(
      manifest.contributes.menus.commandPalette.map(({ command, when }) => ({
        command,
        when,
      })),
      [
        { command: MENU_COMMANDS.openRoot, when: 'false' },
        { command: MENU_COMMANDS.addRoot, when: 'false' },
      ],
    )
  })
})
