// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

export const GoogleDriveChangesView = Symbol('GoogleDriveChangesView')

export interface GoogleDriveChangesView {
  open(): Promise<void>
  close(): Promise<void>
}
