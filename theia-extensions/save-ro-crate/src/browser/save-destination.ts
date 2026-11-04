// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'

const GOOGLE_DRIVE_FILE_SYSTEM_SCHEME = 'gdrive'

export const isGoogleDriveWorkspace = (rootUri: URI): boolean =>
  rootUri.scheme === GOOGLE_DRIVE_FILE_SYSTEM_SCHEME
