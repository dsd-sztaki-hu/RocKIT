// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

export type { RemoteResourceIdentity } from '../common/remote-resource-identity'
/** Provider-neutral save contracts with no workspace or vendor UI side effects. */
export * from '../common/remote-storage-save'
export * from './remote-storage-save-coordinator'

import type URI from '@theia/core/lib/common/uri'
import type { WriteFileOptions } from '@theia/filesystem/lib/common/files'

/** Optional Electron guard for metadata written through a synced local mount. */
export const DesktopMountedMetadataSaveGuard = Symbol('DesktopMountedMetadataSaveGuard')
export interface DesktopMountedMetadataSavePreparation {
  options: WriteFileOptions
  crate?: Record<string, unknown>
}
export interface DesktopMountedMetadataSaveGuard {
  prepareWrite(metadataUri: URI): Promise<DesktopMountedMetadataSavePreparation | undefined>
  completeWrite(metadataUri: URI, crate: Record<string, unknown>): Promise<void>
}
