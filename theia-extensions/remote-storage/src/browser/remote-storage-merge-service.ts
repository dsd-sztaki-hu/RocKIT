// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'
import { RemoteChangeEntry, RemoteFieldResolution } from '../common/remote-ro-crate-merge'

export interface RemoteMergeConflict {
  name: string
  revision: string
  conflictingPaths: string[]
}

export type RemoteMergePreview =
  | {
      status: 'merged'
      metadataJson: string
      revision: string
      localChangeCount: number
      remoteChangeCount: number
      changes: RemoteChangeEntry[]
    }
  | {
      status: 'conflict'
      conflict: RemoteMergeConflict
      revision: string
      localChangeCount: number
      remoteChangeCount: number
      changes: RemoteChangeEntry[]
    }

export const RemoteStorageMergeService = Symbol('RemoteStorageMergeService')

export interface RemoteStorageMergeService {
  preview(
    metadataUri: URI,
    localContent: Uint8Array,
    baseContent: Uint8Array,
    resolutions?: Readonly<Record<string, RemoteFieldResolution>>,
  ): Promise<RemoteMergePreview>
}
