// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

/** Applies provider-neutral remote metadata to the open RO-Crate editor. */
export const RemoteStorageReloadService = Symbol('RemoteStorageReloadService')

export interface RemoteStorageReloadService {
  reload(metadataJson?: string, onlyIfClean?: boolean): Promise<void>
  previewMerge(
    workspaceUri: string,
    metadataJson: string,
    expectedCrate: Record<string, unknown>,
  ): Promise<void>
}
