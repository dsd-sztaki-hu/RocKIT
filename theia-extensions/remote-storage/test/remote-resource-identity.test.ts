// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import {
  isSameRemoteResource,
  RemoteResourceIdentity,
  remoteResourceIdentityKey,
} from '../src/common/remote-resource-identity'

const identity = (
  overrides: Partial<RemoteResourceIdentity> = {},
): RemoteResourceIdentity => ({
  providerId: 'google-drive',
  accountId: 'account@example.test',
  rootId: 'root-id',
  fileId: 'file-id',
  revision: 'version:1',
  path: 'data/old-name.csv',
  modifiedAt: 1,
  ...overrides,
})

describe('RemoteResourceIdentity', () => {
  test('stays stable across moves, renames, and revision updates', () => {
    const before = identity()
    const after = identity({
      path: 'archive/new-name.csv',
      revision: 'version:2',
      modifiedAt: 2,
    })

    expect(remoteResourceIdentityKey(after)).toBe(remoteResourceIdentityKey(before))
    expect(isSameRemoteResource(before, after)).toBe(true)
  })

  test.each([
    ['providerId', { providerId: 'another-provider' }],
    ['accountId', { accountId: 'another@example.test' }],
    ['rootId', { rootId: 'another-root' }],
    ['fileId', { fileId: 'another-file' }],
  ] as const)('distinguishes a different %s', (_field, overrides) => {
    expect(isSameRemoteResource(identity(), identity(overrides))).toBe(false)
  })
})
