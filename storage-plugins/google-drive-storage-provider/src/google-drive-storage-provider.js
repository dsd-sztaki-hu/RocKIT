// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { GoogleDriveApiClient, GoogleDriveApiError } = require('./google-drive-api-client')
const {
  GoogleDriveChangeMonitor,
  REPORT_CHANGES_COMMAND,
} = require('./google-drive-change-monitor')
const { GoogleDriveChangeSource } = require('./google-drive-change-source')
const { GoogleDriveFileSystemProvider } = require('./google-drive-file-system-provider')
const {
  CONNECTION_METADATA_KEY,
  GoogleDriveOAuthClient,
  GoogleDriveOAuthError,
} = require('./google-drive-oauth-client')
const { resolveGoogleDriveOAuthConfig } = require('./google-drive-oauth-config')
const { createHash } = require('node:crypto')
const { GoogleDriveRootSelector } = require('./google-drive-root-selector')
const {
  GoogleDriveSynchronizationService,
} = require('./google-drive-synchronization-service')

// VS Code and Theia treat extension identifiers as case-insensitive and expose
// the canonical lowercase form through ExtensionContext.
const EXTENSION_ID = 'sztaki-dsd.google-drive-storage-provider'
const PROVIDER_ID = 'google-drive'
const FILE_SYSTEM_SCHEME = 'gdrive'
const PROTOCOL_VERSION = '1.0'

const HOST_COMMANDS = Object.freeze({
  registerProvider: 'rockit.remoteStorage.registerProvider',
  unregisterProvider: 'rockit.remoteStorage.unregisterProvider',
  reportConnectionStatus: 'rockit.remoteStorage.reportConnectionStatus',
  reportChanges: REPORT_CHANGES_COMMAND,
})

const OPERATION_COMMANDS = Object.freeze({
  connect: 'rockit.googleDrive.connect',
  disconnect: 'rockit.googleDrive.disconnect',
  getConnectionStatus: 'rockit.googleDrive.getConnectionStatus',
  selectRoot: 'rockit.googleDrive.selectRoot',
  resolveResource: 'rockit.googleDrive.resolveResource',
  getChanges: 'rockit.googleDrive.getChanges',
  refresh: 'rockit.googleDrive.refresh',
  writeFile: 'rockit.googleDrive.writeFile',
})

const UI_COMMANDS = Object.freeze({
  openRoot: 'data-sources.open.google-drive-folder',
  addRoot: 'data-sources.add.google-drive-folder',
  switchAccount: 'data-sources.google-drive.switch-account',
  disconnect: 'data-sources.google-drive.disconnect',
  reconnect: 'data-sources.google-drive.reconnect',
  refresh: 'data-sources.google-drive.refresh',
})

// Menu-only commands are declared separately so the plugin can contribute to
// RocKIT's provider-neutral submenus without duplicating command-palette items.
const MENU_COMMANDS = Object.freeze({
  openRoot: 'rockit.googleDrive.menu.openRoot',
  addRoot: 'rockit.googleDrive.menu.addRoot',
})

const HOST_UI_COMMANDS = Object.freeze({
  openRoot: 'rockit.remoteStorage.openProviderRoot',
  disconnectProvider: 'rockit.remoteStorage.disconnectProvider',
  reconnectProvider: 'rockit.remoteStorage.reconnectProvider',
  refreshProvider: 'rockit.remoteStorage.refreshProvider',
})

const CAPABILITIES = Object.freeze([
  'authentication',
  'account-switching',
  'root-selection',
  'filesystem-read',
  'filesystem-write',
  'filesystem-watch',
  'filesystem-rename',
  'filesystem-delete',
  'stable-resource-identities',
  'resource-revisions',
  'incremental-changes',
  'manual-refresh',
  'expected-revision-writes',
])

const PROVIDER_REGISTRATION = Object.freeze({
  id: PROVIDER_ID,
  displayName: 'Google Drive',
  extensionId: EXTENSION_ID,
  protocolVersion: PROTOCOL_VERSION,
  schemes: Object.freeze([FILE_SYSTEM_SCHEME]),
  capabilities: CAPABILITIES,
  operations: OPERATION_COMMANDS,
})

let activeState

/**
 * Registers the plugin boundary and composes its authentication, Drive API,
 * filesystem adapter, change source, and provider-operation modules.
 *
 * @param {typeof import('vscode')} vscode
 * @param {import('vscode').ExtensionContext} context
 * @param {object} options
 */
async function activateGoogleDriveStorageProvider(vscode, context, options = {}) {
  const extensionId = context?.extension?.id
  if (typeof extensionId !== 'string' || extensionId.toLowerCase() !== EXTENSION_ID) {
    throw new Error(
      `Google Drive storage provider expected extension id '${EXTENSION_ID}', received '${String(extensionId)}'.`,
    )
  }
  if (activeState) {
    throw new Error('Google Drive storage provider is already active.')
  }

  const oauthConfig = options.oauthConfig ?? resolveGoogleDriveOAuthConfig()
  const storageContext = oauthConfig.clientType === 'web'
    ? createScopedStorageContext(context, oauthConfig.isolatedInstanceId)
    : context
  const oauthClient =
    options.oauthClient ??
    new GoogleDriveOAuthClient(vscode, storageContext, oauthConfig, options.oauthClientOptions)
  const apiClient =
    options.apiClient ?? new GoogleDriveApiClient(oauthClient, options.apiClientOptions)
  const changeSource = options.changeSource ?? new GoogleDriveChangeSource(apiClient)
  const connectionMetadata = restoreConnectionMetadata(storageContext.globalState)
  const fileSystemProvider = new GoogleDriveFileSystemProvider(vscode, apiClient)
  const synchronizationService =
    options.synchronizationService ??
    new GoogleDriveSynchronizationService(apiClient, fileSystemProvider, changeSource, {
      ...options.synchronizationOptions,
      accountId:
        connectionMetadata?.accountId ?? options.synchronizationOptions?.accountId,
    })
  const changeMonitor =
    options.changeMonitor ??
    new GoogleDriveChangeMonitor(
      vscode,
      storageContext,
      synchronizationService,
      fileSystemProvider,
      options.changeMonitorOptions,
    )
  const rootSelector =
    options.rootSelector ?? new GoogleDriveRootSelector(vscode, apiClient, oauthClient, fileSystemProvider)
  const backgroundController = new AbortController()
  const disposables = [
    fileSystemProvider,
    oauthClient,
    changeMonitor,
    {
      dispose: () => backgroundController.abort(),
    },
  ]
  const subscriptionStart = context.subscriptions.length
  try {
    disposables.push(
      vscode.workspace.registerFileSystemProvider(
        FILE_SYSTEM_SCHEME,
        fileSystemProvider,
        { isCaseSensitive: true },
      ),
    )
    registerOperationCommands(
      vscode,
      disposables,
      oauthClient,
      synchronizationService,
      changeMonitor,
      rootSelector,
      fileSystemProvider,
    )
    registerUiCommands(vscode, disposables)
    context.subscriptions.push(...disposables)
    const apiValue = {
      extensionId,
      providerId: PROVIDER_ID,
      scheme: FILE_SYSTEM_SCHEME,
      protocolVersion: PROTOCOL_VERSION,
      operationCommands: OPERATION_COMMANDS,
      connectionMetadata,
      oauthConfig: publicOAuthConfig(oauthConfig),
    }
    const state = {
      api: undefined,
      extensionId,
      disposables,
      providerRegistered: false,
      hostRegistration: undefined,
      backgroundSignal: backgroundController.signal,
      components: {
        oauthClient,
        apiClient,
        changeSource,
        fileSystemProvider,
        synchronizationService,
        changeMonitor,
        rootSelector,
      },
    }
    const registerWithHost = async () => {
      try {
        await vscode.commands.executeCommand(HOST_COMMANDS.registerProvider, {
          provider: PROVIDER_REGISTRATION,
        })
        state.providerRegistered = true
        changeMonitor.start()
        const connectionStatus = await oauthClient.getConnectionStatus()
        await vscode.commands.executeCommand(HOST_COMMANDS.reportConnectionStatus, {
          providerId: PROVIDER_ID,
          status: connectionStatus,
        })
      } catch (error) {
        if (state.providerRegistered) {
          await unregisterProvider(vscode, extensionId).catch(() => undefined)
        }
        if (activeState === state) {
          activeState = undefined
        }
        disposeAll(disposables)
        context.subscriptions.splice(subscriptionStart)
        throw error
      }
    }
    const hostRegistration = options.registerWithHostInline
      ? registerWithHost()
      : new Promise((resolve, reject) => {
          setTimeout(() => void registerWithHost().then(resolve, reject), 0)
        })
    Object.defineProperty(apiValue, 'ready', {
      enumerable: false,
      value: hostRegistration,
    })
    const api = Object.freeze(apiValue)
    state.api = api
    state.hostRegistration = hostRegistration
    activeState = state

    if (options.registerWithHostInline) {
      await hostRegistration
    } else {
      void hostRegistration.catch((error) => {
        const message = `Google Drive storage provider could not register with RocKIT: ${error instanceof Error ? error.message : String(error)}`
        void vscode.window?.showErrorMessage?.(message)
      })
    }
    return api
  } catch (error) {
    disposeAll(disposables)
    throw error
  }
}

/** @param {typeof import('vscode')} vscode */
async function deactivateGoogleDriveStorageProvider(vscode) {
  const state = activeState
  if (!state) {
    return
  }
  activeState = undefined
  try {
    await state.hostRegistration?.catch(() => undefined)
    if (state.providerRegistered) {
      await unregisterProvider(vscode, state.extensionId)
    }
  } finally {
    disposeAll(state.disposables)
  }
}

function getActiveGoogleDriveStorageProvider() {
  return activeState?.api
}

function getGoogleDriveBackgroundSignal() {
  return activeState?.backgroundSignal
}

function getGoogleDriveProviderComponents() {
  return activeState?.components
}

function registerOperationCommands(
  vscode,
  disposables,
  oauthClient,
  synchronizationService,
  changeMonitor,
  rootSelector,
  fileSystemProvider,
) {
  const handlers = {
    connect: (input) =>
      runOAuthOperation(vscode, oauthClient, 'connect', () =>
        oauthClient.connect(Boolean(input?.forceAccountSelection)),
      ),
    disconnect: () =>
      runOAuthOperation(vscode, oauthClient, 'disconnect', () =>
        oauthClient.disconnect(),
      ),
    getConnectionStatus: () =>
      runOAuthOperation(vscode, oauthClient, 'getConnectionStatus', () =>
        oauthClient.getConnectionStatus(),
      ),
    resolveResource: (input) =>
      runProviderOperation('resolveResource', () =>
        synchronizationService.resolveResource(input),
      ),
    getChanges: (input) =>
      runProviderOperation('getChanges', () => changeMonitor.getChanges(input)),
    refresh: (input) =>
      runProviderOperation('refresh', async () => {
        if (!Array.isArray(input?.uris) || input.uris.length === 0) {
          throw new GoogleDriveApiError(
            'invalid-request',
            'At least one mounted Google Drive URI is required.',
            { retryable: false },
          )
        }
        const roots = input.uris.map((value) => {
          const location = fileSystemProvider.parseResource(vscode.Uri.parse(value))
          return { providerId: PROVIDER_ID, rootId: location.rootId }
        })
        await changeMonitor.refreshRoots(roots)
        const status = await oauthClient.getConnectionStatus()
        await reportConnectionStatus(vscode, status)
        return { status, checkedAt: oauthClient.now() }
      }),
    selectRoot: (input) =>
      runProviderOperation('selectRoot', () => rootSelector.selectRoot(input)),
    writeFile: (input) =>
      runProviderOperation('writeFile', () => synchronizationService.writeFile(input)),
  }
  for (const [operation, commandId] of Object.entries(OPERATION_COMMANDS)) {
    const handler = handlers[operation] ?? (() => unsupported(operation))
    disposables.push(vscode.commands.registerCommand(commandId, handler))
  }
}

function registerUiCommands(vscode, disposables) {
  const execute = (command, input = {}) =>
    vscode.commands.executeCommand(command, { providerId: PROVIDER_ID, ...input })
  const handlers = {
    [UI_COMMANDS.openRoot]: () =>
      execute(HOST_UI_COMMANDS.openRoot, { purpose: 'workspace' }),
    [UI_COMMANDS.addRoot]: () =>
      execute(HOST_UI_COMMANDS.openRoot, { purpose: 'data-source' }),
    [UI_COMMANDS.switchAccount]: () =>
      execute(HOST_UI_COMMANDS.openRoot, {
        purpose: 'workspace',
        forceAccountSelection: true,
      }),
    [UI_COMMANDS.disconnect]: () => execute(HOST_UI_COMMANDS.disconnectProvider),
    [UI_COMMANDS.reconnect]: () => execute(HOST_UI_COMMANDS.reconnectProvider),
    [UI_COMMANDS.refresh]: () => execute(HOST_UI_COMMANDS.refreshProvider),
    [MENU_COMMANDS.openRoot]: () =>
      execute(HOST_UI_COMMANDS.openRoot, { purpose: 'workspace' }),
    [MENU_COMMANDS.addRoot]: () =>
      execute(HOST_UI_COMMANDS.openRoot, { purpose: 'data-source' }),
  }
  for (const [commandId, handler] of Object.entries(handlers)) {
    disposables.push(vscode.commands.registerCommand(commandId, handler))
  }
}

async function runProviderOperation(operation, action) {
  try {
    return success(copy(await action()))
  } catch (error) {
    const normalized =
      error instanceof GoogleDriveApiError
        ? error
        : new GoogleDriveApiError(
            'internal',
            error instanceof Error ? error.message : String(error),
            { retryable: false },
          )
    return { ok: false, error: normalized.toProviderError(operation) }
  }
}

async function runOAuthOperation(vscode, oauthClient, operation, action) {
  try {
    const status = await action()
    await reportConnectionStatus(vscode, status)
    return success(copy(status))
  } catch (error) {
    const normalized =
      error instanceof GoogleDriveOAuthError
        ? error
        : new GoogleDriveOAuthError(
            'temporarily-unavailable',
            error instanceof Error ? error.message : String(error),
            { retryable: true },
          )
    const providerError = {
      type: 'remote-storage-provider-error',
      code: normalized.code,
      message: normalized.message,
      providerId: PROVIDER_ID,
      operation,
      ...(normalized.retryable !== undefined ? { retryable: normalized.retryable } : {}),
    }
    const state = normalized.code === 'authentication-expired' ? 'expired' : 'error'
    await reportConnectionStatus(vscode, {
      state,
      error: providerError,
      checkedAt: oauthClient.now(),
    }).catch(() => undefined)
    return { ok: false, error: providerError }
  }
}

async function reportConnectionStatus(vscode, status) {
  await vscode.commands.executeCommand(HOST_COMMANDS.reportConnectionStatus, {
    providerId: PROVIDER_ID,
    status,
  })
}

function restoreConnectionMetadata(globalState) {
  const stored = globalState?.get?.(CONNECTION_METADATA_KEY)
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    return undefined
  }
  const accountId = nonEmptyString(stored.accountId)
  if (!accountId) {
    return undefined
  }
  const displayName = nonEmptyString(stored.displayName)
  const lastConnectedAt = Number.isFinite(stored.lastConnectedAt)
    ? stored.lastConnectedAt
    : undefined
  return Object.freeze({
    accountId,
    ...(displayName ? { displayName } : {}),
    ...(lastConnectedAt !== undefined ? { lastConnectedAt } : {}),
  })
}

function success(value) {
  return { ok: true, value }
}

function unsupported(operation) {
  return {
    ok: false,
    error: {
      type: 'remote-storage-provider-error',
      code: 'unsupported',
      message: `Google Drive operation '${operation}' has not been migrated to the plugin yet.`,
      providerId: PROVIDER_ID,
      operation,
    },
  }
}

async function unregisterProvider(vscode, extensionId) {
  await vscode.commands.executeCommand(HOST_COMMANDS.unregisterProvider, {
    providerId: PROVIDER_ID,
    extensionId,
  })
}

function disposeAll(disposables) {
  for (const disposable of [...disposables].reverse()) {
    disposable.dispose()
  }
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function copy(value) {
  return JSON.parse(JSON.stringify(value))
}

function publicOAuthConfig(config) {
  const {
    clientSecret: _clientSecret,
    callbackPort: _callbackPort,
    isolatedInstanceId: _isolatedInstanceId,
    ...publicConfig
  } = config
  return Object.freeze(publicConfig)
}

/** Namespace all persisted Drive state by the isolated backend instance. */
function createScopedStorageContext(context, instanceId) {
  if (typeof instanceId !== 'string' || !instanceId.trim()) {
    throw new Error('Browser Google Drive requires an isolated instance identifier.')
  }
  const suffix = createHash('sha256').update(instanceId).digest('hex').slice(0, 24)
  const key = (name) => `${name}:${suffix}`
  return {
    secrets: {
      get: (name) => context.secrets.get(key(name)),
      store: (name, value) => context.secrets.store(key(name), value),
      delete: (name) => context.secrets.delete(key(name)),
    },
    globalState: {
      get: (name, defaultValue) => context.globalState.get(key(name), defaultValue),
      update: (name, value) => context.globalState.update(key(name), value),
    },
  }
}

module.exports = {
  EXTENSION_ID,
  PROVIDER_ID,
  FILE_SYSTEM_SCHEME,
  PROTOCOL_VERSION,
  CONNECTION_METADATA_KEY,
  HOST_COMMANDS,
  HOST_UI_COMMANDS,
  MENU_COMMANDS,
  OPERATION_COMMANDS,
  PROVIDER_REGISTRATION,
  UI_COMMANDS,
  activateGoogleDriveStorageProvider,
  deactivateGoogleDriveStorageProvider,
  getActiveGoogleDriveStorageProvider,
  getGoogleDriveBackgroundSignal,
  getGoogleDriveProviderComponents,
  createScopedStorageContext,
  restoreConnectionMetadata,
}
