/** @jest-environment jsdom */

// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'
import { FileStat } from '@theia/filesystem/lib/common/files'
import { RemoteStorageWorkspaceService } from '../src/browser/remote-storage-workspace-service'
import { RemoteWorkspaceProviderRegistry } from '../src/browser/remote-workspace-provider-registry'

const TestRemoteWorkspaceProvider = {
  id: 'test-provider',
  label: 'Test Provider',
  scheme: 'testremote',
  workspaceUriFromHash: (hash: string) => {
    const value = decodeURI(hash.substring(1))
    return new URI(value).scheme === 'testremote' ? value : undefined
  },
}

class TestRemoteStorageWorkspaceService extends RemoteStorageWorkspaceService {
  stat: FileStat | undefined
  onResolve: (() => void | Promise<void>) | undefined
  shellAttached: Promise<void> = Promise.resolve()
  setWorkspaceCalls: Array<FileStat | undefined> = []
  readonly errors: string[] = []
  readonly loadMaskMessages: string[] = []
  loadMaskDisposeCalls = 0

  setRegistry(registry: RemoteWorkspaceProviderRegistry): void {
    ;(
      this as unknown as {
        remoteProviders: RemoteWorkspaceProviderRegistry
      }
    ).remoteProviders = registry
  }

  async defaultWorkspaceUri(): Promise<string | undefined> {
    return this.getDefaultWorkspaceUri()
  }

  async start(): Promise<void> {
    Object.assign(this, {
      fileService: {
        onDidFilesChange: () => undefined,
        resolve: async () => {
          await this.onResolve?.()
          return this.stat
        },
      },
      fsPreferences: { onPreferenceChanged: () => undefined },
      messageService: { error: (message: string) => this.errors.push(message) },
      frontendState: {
        reachedState: (state: string) => {
          expect(state).toBe('attached_shell')
          return this.shellAttached
        },
      },
      loadMask: {
        show: ({ message }: { message?: string }) => {
          this.loadMaskMessages.push(message ?? '')
          return {
            dispose: () => {
              this.loadMaskDisposeCalls += 1
            },
          }
        },
      },
    })
    await this.doInit()
  }

  workspacePath(resource: URI): string {
    return this.getWorkspacePath(resource)
  }

  protected override async toFileStat(): Promise<FileStat | undefined> {
    await this.onResolve?.()
    return this.stat
  }

  protected override async setWorkspace(
    workspaceStat: FileStat | undefined,
  ): Promise<void> {
    this.setWorkspaceCalls.push(workspaceStat)
  }
}

const workspace = new URI('testremote://storage/1AbC/Dataset')
const workspaceStat: FileStat = {
  resource: workspace,
  name: 'Dataset',
  isFile: false,
  isDirectory: true,
  isSymbolicLink: false,
  isReadonly: false,
}

describe('RemoteStorageWorkspaceService', () => {
  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'window')
  })

  test('restores and opens an existing remote workspace through the registry', async () => {
    const registry = new RemoteWorkspaceProviderRegistry()
    registry.register(TestRemoteWorkspaceProvider)
    const service = new TestRemoteStorageWorkspaceService()
    service.setRegistry(registry)
    service.stat = workspaceStat
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location: { hash: `#${encodeURI(workspace.toString())}` } },
    })

    expect(service.canHandle(workspace)).toBe(true)
    await expect(service.defaultWorkspaceUri()).resolves.toBe(workspace.toString())
    expect(service.workspacePath(workspace)).toBe(workspace.toString())

    await service.openWorkspace(workspace)

    expect(service.setWorkspaceCalls).toEqual([workspaceStat])
  })

  test('reports a known provider that is currently unavailable', async () => {
    const registry = new RemoteWorkspaceProviderRegistry()
    const registration = registry.register(TestRemoteWorkspaceProvider)
    registration.dispose()
    const service = new TestRemoteStorageWorkspaceService()
    service.setRegistry(registry)

    expect(service.canHandle(workspace)).toBe(true)
    await expect(service.openWorkspace(workspace)).rejects.toThrow(
      'Test Provider remote storage provider',
    )
  })

  test('lets URI resolution activate a hosted provider in a new window', async () => {
    const registry = new RemoteWorkspaceProviderRegistry()
    registry.declare(TestRemoteWorkspaceProvider)
    const service = new TestRemoteStorageWorkspaceService()
    service.setRegistry(registry)
    service.stat = workspaceStat
    service.onResolve = () => {
      registry.register(TestRemoteWorkspaceProvider)
    }

    expect(registry.get(workspace.scheme)).toBeUndefined()
    await service.openWorkspace(workspace)

    expect(registry.get(workspace.scheme)).toBeDefined()
    expect(service.setWorkspaceCalls).toEqual([workspaceStat])
  })

  test('restores the requested remote folder on new-window startup', async () => {
    const registry = new RemoteWorkspaceProviderRegistry()
    registry.declare(TestRemoteWorkspaceProvider)
    const service = new TestRemoteStorageWorkspaceService()
    service.setRegistry(registry)
    service.stat = workspaceStat
    let attachShell: () => void = () => undefined
    service.shellAttached = new Promise<void>((resolve) => {
      attachShell = resolve
    })
    let allowProviderActivation: () => void = () => undefined
    const providerActivation = new Promise<void>((resolve) => {
      allowProviderActivation = resolve
    })
    service.onResolve = async () => {
      await providerActivation
      registry.register(TestRemoteWorkspaceProvider)
    }
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location: { hash: `#${encodeURI(workspace.toString())}` } },
    })

    const startup = service.start()
    expect((await service.roots).map((root) => root.resource.toString())).toEqual([
      workspace.toString(),
    ])
    await expect(service.ready).resolves.toBeUndefined()
    expect(service.setWorkspaceCalls).toEqual([])
    expect(registry.get(workspace.scheme)).toBeUndefined()
    attachShell()
    allowProviderActivation()
    await startup

    expect(service.setWorkspaceCalls.map((stat) => stat?.resource.toString())).toEqual([
      workspace.toString(),
    ])
    expect(service.setWorkspaceCalls[0]).toBe(workspaceStat)
    expect(service.errors).toEqual([])
    expect(service.loadMaskMessages).toEqual([
      'Connecting to Test Provider and opening the remote folder…',
    ])
    expect(service.loadMaskDisposeCalls).toBe(1)
    await expect(service.ready).resolves.toBeUndefined()
  })

  test('shows a failed remote restore without reopening the old local folder', async () => {
    const registry = new RemoteWorkspaceProviderRegistry()
    registry.declare(TestRemoteWorkspaceProvider)
    const service = new TestRemoteStorageWorkspaceService()
    service.setRegistry(registry)
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location: { hash: `#${encodeURI(workspace.toString())}` } },
    })

    await service.start()

    expect(service.setWorkspaceCalls).toEqual([undefined])
    expect(service.errors).toEqual([
      expect.stringContaining(`Could not open the remote folder “${workspace.toString()}”`),
    ])
    expect(service.loadMaskDisposeCalls).toBe(1)
    await expect(service.ready).resolves.toBeUndefined()
  })

  test('reports a stalled remote provider instead of hanging startup', async () => {
    const registry = new RemoteWorkspaceProviderRegistry()
    registry.declare(TestRemoteWorkspaceProvider)
    const service = new TestRemoteStorageWorkspaceService()
    service.setRegistry(registry)
    service.onResolve = () => new Promise<void>(() => undefined)
    Object.assign(service, { remoteResolveTimeoutMs: 5 })
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location: { hash: `#${encodeURI(workspace.toString())}` } },
    })

    await service.start()

    expect(service.setWorkspaceCalls).toEqual([undefined])
    expect(service.errors[0]).toContain('did not respond within 30 seconds')
    await expect(service.ready).resolves.toBeUndefined()
  })

  test('restores a saved remote URI after its persisted provider becomes unavailable', async () => {
    const registry = new RemoteWorkspaceProviderRegistry()
    Object.assign(registry, {
      browserStorage: {
        getItem: () =>
          JSON.stringify([
            { id: 'test-provider', label: 'Test Provider', scheme: 'testremote' },
          ]),
        setItem: () => undefined,
      },
    })
    ;(registry as unknown as { init(): void }).init()
    const service = new TestRemoteStorageWorkspaceService()
    service.setRegistry(registry)
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location: { hash: `#${encodeURI(workspace.toString())}` } },
    })

    expect(service.canHandle(workspace)).toBe(true)
    await expect(service.defaultWorkspaceUri()).resolves.toBe(workspace.toString())
    await expect(service.openWorkspace(workspace)).rejects.toThrow(
      'Test Provider remote storage provider',
    )
  })
})
