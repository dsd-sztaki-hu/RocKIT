// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'
import { GOOGLE_DRIVE_FILE_SYSTEM_SCHEME } from './google-drive-oauth-protocol'

export function googleDriveWorkspaceUriFromHash(hash: string): string | undefined {
  if (hash.length <= 1) {
    return undefined
  }
  const value = decodeURI(hash.substring(1))
  return new URI(value).scheme === GOOGLE_DRIVE_FILE_SYSTEM_SCHEME ? value : undefined
}
