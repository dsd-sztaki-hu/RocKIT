// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { MaybePromise, nls } from '@theia/core/lib/common'
import URI from '@theia/core/lib/common/uri'
import {
  WorkspaceInput,
  WorkspaceService,
} from '@theia/workspace/lib/browser/workspace-service'
import { GOOGLE_DRIVE_FILE_SYSTEM_SCHEME } from '../common/google-drive-oauth-protocol'
import { googleDriveWorkspaceUriFromHash } from '../common/google-drive-workspace-uri'

/**
 * Lets Theia keep a Google Drive folder as the current workspace instead of
 * converting its URI to a local file path while opening or restoring it.
 */
export class GoogleDriveWorkspaceService extends WorkspaceService {
  override canHandle(uri: URI): boolean {
    return uri.scheme === GOOGLE_DRIVE_FILE_SYSTEM_SCHEME || super.canHandle(uri)
  }

  override async openWorkspace(uri: URI, options?: WorkspaceInput): Promise<void> {
    if (
      uri.scheme === GOOGLE_DRIVE_FILE_SYSTEM_SCHEME &&
      this._ready.state === 'unresolved'
    ) {
      const stat = await this.toFileStat(uri)
      if (!stat?.isDirectory) {
        throw new Error(
          nls.localize(
            'rockit/dataSources/googleDriveInvalidWorkspace',
            'Invalid Google Drive workspace folder.',
          ),
        )
      }
      await this.setWorkspace(stat)
      return
    }
    return super.openWorkspace(uri, options)
  }

  protected override getDefaultWorkspaceUri(): MaybePromise<string | undefined> {
    const googleDriveUri = googleDriveWorkspaceUriFromHash(window.location.hash)
    if (googleDriveUri) {
      return googleDriveUri
    }
    return super.getDefaultWorkspaceUri()
  }

  protected override getWorkspacePath(resource: URI): string {
    if (resource.scheme === GOOGLE_DRIVE_FILE_SYSTEM_SCHEME) {
      return resource.toString()
    }
    return super.getWorkspacePath(resource)
  }
}
