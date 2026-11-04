// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

export const GOOGLE_DRIVE_OAUTH_PATH = '/services/google-drive-oauth'
export const GOOGLE_DRIVE_OAUTH_CALLBACK_PATH = '/oauth/google-drive'
export const GOOGLE_DRIVE_FILE_SYSTEM_SCHEME = 'gdrive'
export const GOOGLE_DRIVE_REMOTE_RELOADED_MARKER =
  'ROCKIT_GOOGLE_DRIVE_REMOTE_RELOADED'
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
  path: string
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
}

export type GoogleDriveWriteResult =
  | { status: 'written' }
  | { status: 'conflict'; conflict: GoogleDriveWriteConflict }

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
  readFile(resourceUri: string): Promise<Uint8Array>
  getRemoteChange(
    resourceUri: string,
  ): Promise<GoogleDriveWriteConflict | undefined>
  createDirectory(resourceUri: string): Promise<void>
  writeFile(
    resourceUri: string,
    content: Uint8Array,
    overwriteRemoteChanges?: boolean,
  ): Promise<GoogleDriveWriteResult>
  rename(sourceUri: string, targetUri: string, overwrite?: boolean): Promise<void>
  delete(resourceUri: string): Promise<void>
}
