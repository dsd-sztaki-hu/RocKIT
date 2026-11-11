// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import {
  GOOGLE_DRIVE_FILE_SYSTEM_SCHEME,
  GOOGLE_DRIVE_PROVIDER_ID,
} from '../common/google-drive-oauth-protocol'
import { googleDriveWorkspaceUriFromHash } from '../common/google-drive-workspace-uri'
import { RemoteWorkspaceProvider } from './remote-workspace-provider-registry'

export const GoogleDriveRemoteWorkspaceProvider: RemoteWorkspaceProvider = {
  id: GOOGLE_DRIVE_PROVIDER_ID,
  label: 'Google Drive',
  scheme: GOOGLE_DRIVE_FILE_SYSTEM_SCHEME,
  workspaceUriFromHash: googleDriveWorkspaceUriFromHash,
}
