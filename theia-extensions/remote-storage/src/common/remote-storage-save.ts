// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

/**
 * Filesystem providers use these provider-neutral markers when a write was
 * completed by loading a merged or newer remote document instead of returning
 * normally. They must survive Theia's filesystem error serialization.
 */
export const REMOTE_STORAGE_SAVE_MERGED_MARKER = 'ROCKIT_REMOTE_STORAGE_SAVE_MERGED'
export const REMOTE_STORAGE_SAVE_RELOADED_MARKER = 'ROCKIT_REMOTE_STORAGE_SAVE_RELOADED'

export type RemoteStorageWriteInterruption = 'merged' | 'reloaded'

export function remoteStorageWriteInterruption(
  error: unknown,
): RemoteStorageWriteInterruption | undefined {
  const message = String(error)
  if (message.includes(REMOTE_STORAGE_SAVE_MERGED_MARKER)) {
    return 'merged'
  }
  if (message.includes(REMOTE_STORAGE_SAVE_RELOADED_MARKER)) {
    return 'reloaded'
  }
  return undefined
}
