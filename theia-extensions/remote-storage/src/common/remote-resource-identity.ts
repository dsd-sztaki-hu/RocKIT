// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

/**
 * Stable identity for a resource owned by a remote-storage provider.
 *
 * `path`, `revision`, and `modifiedAt` describe the current observation and may
 * change. Provider, account, root, and file ID identify the resource itself.
 */
export interface RemoteResourceIdentity {
  providerId: string
  accountId?: string
  rootId: string
  fileId: string
  revision: string
  path: string
  modifiedAt?: number
}

/** Returns a stable map key that deliberately excludes mutable observations. */
export function remoteResourceIdentityKey(identity: RemoteResourceIdentity): string {
  return JSON.stringify([
    identity.providerId,
    identity.accountId ?? '',
    identity.rootId,
    identity.fileId,
  ])
}

/** True when two observations refer to the same provider-owned resource. */
export function isSameRemoteResource(
  left: RemoteResourceIdentity,
  right: RemoteResourceIdentity,
): boolean {
  return remoteResourceIdentityKey(left) === remoteResourceIdentityKey(right)
}
