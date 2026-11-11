// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { GoogleDriveRemoteWorkspaceProvider } from '../src/browser/google-drive-remote-workspace-provider'
import { RemoteWorkspaceProviderRegistry } from '../src/browser/remote-workspace-provider-registry'

describe('RemoteWorkspaceProviderRegistry', () => {
  test('resolves registered schemes and remembers them after disposal', () => {
    const registry = new RemoteWorkspaceProviderRegistry()
    const registration = registry.register(GoogleDriveRemoteWorkspaceProvider)
    const workspace = 'gdrive://drive/1AbC/Dataset'

    expect(registry.get('GDRIVE')?.id).toBe('google-drive')
    expect(registry.workspaceUriFromHash(`#${encodeURI(workspace)}`)).toBe(workspace)

    registration.dispose()

    expect(registry.get('gdrive')).toBeUndefined()
    expect(registry.getKnown('gdrive')?.label).toBe('Google Drive')
    expect(registry.workspaceUriFromHash(`#${encodeURI(workspace)}`)).toBe(workspace)
  })

  test('rejects malformed and conflicting registrations', () => {
    const registry = new RemoteWorkspaceProviderRegistry()
    registry.register(GoogleDriveRemoteWorkspaceProvider)

    expect(() => registry.register(GoogleDriveRemoteWorkspaceProvider)).toThrow(
      "Remote workspace provider 'google-drive' is already registered.",
    )
    expect(() =>
      registry.register({
        id: 'other-provider',
        label: 'Other provider',
        scheme: 'gdrive',
      }),
    ).toThrow("Remote workspace scheme 'gdrive' is already owned by 'google-drive'.")
    expect(() =>
      registry.register({ id: 'Invalid ID', label: 'Invalid', scheme: 'invalid' }),
    ).toThrow("Invalid remote workspace provider id 'Invalid ID'.")
  })
})
