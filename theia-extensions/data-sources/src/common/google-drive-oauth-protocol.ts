// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import {
  GoogleDriveChangeEntry,
  GoogleDriveFieldResolution,
} from './google-drive-json-merge'

export const GOOGLE_DRIVE_OAUTH_PATH = '/services/google-drive-oauth'
export const GOOGLE_DRIVE_OAUTH_CALLBACK_PATH = '/oauth/google-drive'
export const GOOGLE_DRIVE_FILE_SYSTEM_SCHEME = 'gdrive'
export const GOOGLE_DRIVE_REMOTE_RELOADED_MARKER =
  'ROCKIT_GOOGLE_DRIVE_REMOTE_RELOADED'
export const GOOGLE_DRIVE_AUTO_MERGED_MARKER =
  'ROCKIT_GOOGLE_DRIVE_AUTO_MERGED'
export const GOOGLE_DRIVE_AUTHORIZATION_REQUIRED_MARKER =
  'ROCKIT_GOOGLE_DRIVE_AUTHORIZATION_REQUIRED'
export const GoogleDriveOAuthServer = Symbol('GoogleDriveOAuthServer')

export interface GoogleDriveAuthorization {
  authorizationUrl: string
  requestId: string
}

export interface GoogleDriveFolder {
  id: string
  name: string
}

export interface GoogleDriveEntry {
  name: string
  type: 'file' | 'directory'
  size: number
  mtime: number
  ctime: number
}

export interface GoogleDriveTreeEntry extends GoogleDriveEntry {
  id: string
  path: string
  revision?: string
}

export type GoogleDriveTreeChange =
  | {
      type: 'added' | 'deleted' | 'updated'
      id: string
      path: string
      entryType: GoogleDriveEntry['type']
      revision?: string
    }
  | {
      type: 'moved'
      id: string
      oldPath: string
      path: string
      entryType: GoogleDriveEntry['type']
      revision?: string
      revisionChanged: boolean
    }

export interface GoogleDriveTreeRefresh {
  /**
   * The current tree when a baseline is required or a relevant Drive change
   * was detected. An omitted value means the saved change cursor is current.
   */
  entries?: GoogleDriveTreeEntry[]
}

export type GoogleDriveConnectionState =
  | 'connected'
  | 'disconnected'
  | 'expired'
  | 'error'

export interface GoogleDriveConnectionStatus {
  state: GoogleDriveConnectionState
  message?: string
}

export interface GoogleDriveWriteConflict {
  name: string
  modifiedTime?: string
  revision?: string
  reviewRequired?: boolean
  previewOutdated?: boolean
  conflictingPaths?: string[]
  invalidJsonSource?: 'base' | 'local' | 'remote'
  invalidJsonMessage?: string
}

export type GoogleDriveWriteResult =
  | { status: 'written' }
  | {
      status: 'merged'
      localChangeCount: number
      remoteChangeCount: number
      metadataJson: string
    }
  | { status: 'conflict'; conflict: GoogleDriveWriteConflict }

export type GoogleDriveMergePreview =
  | { status: 'current' }
  | {
      status: 'merged'
      metadataJson: string
      revision: string
      localChangeCount: number
      remoteChangeCount: number
      changes: GoogleDriveChangeEntry[]
    }
  | {
      status: 'conflict'
      conflict: GoogleDriveWriteConflict
      revision?: string
      localChangeCount?: number
      remoteChangeCount?: number
      changes?: GoogleDriveChangeEntry[]
    }

export interface GoogleDriveOAuthClient {
  authorizationReady(requestId: string): Promise<void>
}

export interface GoogleDriveOAuthServer {
  setClient(client: GoogleDriveOAuthClient | undefined): void
  startAuthorization(
    clientId: string,
    forceAccountSelection?: boolean,
    redirectUri?: string,
  ): Promise<GoogleDriveAuthorization>
  waitForAuthorization(requestId: string): Promise<void>
  cancelAuthorization(requestId: string): Promise<void>
  disconnect(): Promise<void>
  getConnectionStatus(): Promise<GoogleDriveConnectionStatus>
  listFolders(parentId: string): Promise<GoogleDriveFolder[]>
  getFolderWorkspaceUri(folder: GoogleDriveFolder): Promise<string>
  stat(resourceUri: string): Promise<GoogleDriveEntry>
  readDirectory(resourceUri: string): Promise<GoogleDriveEntry[]>
  scanTree(resourceUri: string): Promise<GoogleDriveTreeEntry[]>
  refreshTree(
    resourceUri: string,
    forceFullScan?: boolean,
  ): Promise<GoogleDriveTreeRefresh>
  readFile(resourceUri: string): Promise<Uint8Array>
  getRemoteChange(
    resourceUri: string,
  ): Promise<GoogleDriveWriteConflict | undefined>
  previewMetadataMerge(
    resourceUri: string,
    localContent: Uint8Array,
    baseContent?: Uint8Array,
    resolutions?: Readonly<Record<string, GoogleDriveFieldResolution>>,
  ): Promise<GoogleDriveMergePreview>
  acceptMetadataMergePreview(resourceUri: string, revision: string): Promise<void>
  cancelMetadataMergePreview(resourceUri: string, revision: string): Promise<void>
  createDirectory(resourceUri: string): Promise<void>
  writeFile(
    resourceUri: string,
    content: Uint8Array,
    overwriteRemoteChanges?: boolean,
  ): Promise<GoogleDriveWriteResult>
  rename(sourceUri: string, targetUri: string, overwrite?: boolean): Promise<void>
  delete(resourceUri: string): Promise<void>
}
