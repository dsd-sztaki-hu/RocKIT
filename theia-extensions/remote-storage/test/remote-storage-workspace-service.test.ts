/** @jest-environment jsdom */

// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'
import { FileStat } from '@theia/filesystem/lib/common/files'
import { GoogleDriveRemoteWorkspaceProvider } from '../src/browser/google-drive-remote-workspace-provider'
import { RemoteStorageWorkspaceService } from '../src/browser/remote-storage-workspace-service'
import { RemoteWorkspaceProviderRegistry } from '../src/browser/remote-workspace-provider-registry'

class TestRemoteStorageWorkspaceService extends RemoteStorageWorkspaceService {
  stat: FileStat | undefined
  setWorkspaceCalls: Array<FileStat | undefined> = []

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

  workspacePath(resource: URI): string {
    return this.getWorkspacePath(resource)
  }

  protected override async toFileStat(): Promise<FileStat | undefined> {
    return this.stat
  }

  protected override async setWorkspace(
    workspaceStat: FileStat | undefined,
  ): Promise<void> {
    this.setWorkspaceCalls.push(workspaceStat)
  }
}

const workspace = new URI('gdrive://drive/1AbC/Dataset')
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

  test('restores and opens an existing gdrive workspace through the registry', async () => {
    const registry = new RemoteWorkspaceProviderRegistry()
    registry.register(GoogleDriveRemoteWorkspaceProvider)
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
    const registration = registry.register(GoogleDriveRemoteWorkspaceProvider)
    registration.dispose()
    const service = new TestRemoteStorageWorkspaceService()
    service.setRegistry(registry)

    expect(service.canHandle(workspace)).toBe(true)
    await expect(service.openWorkspace(workspace)).rejects.toThrow(
      'Google Drive remote storage provider',
    )
  })
})
