// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

export const GOOGLE_DRIVE_OAUTH_PATH = '/services/google-drive-oauth'
export const GoogleDriveOAuthServer = Symbol('GoogleDriveOAuthServer')

export interface GoogleDriveAuthorization {
  authorizationUrl: string
  requestId: string
}

export interface GoogleDriveImportResult {
  importedFileCount: number
  datasetUris: string[]
  warnings: string[]
}

export interface GoogleDriveOAuthServer {
  startAuthorization(clientId: string): Promise<GoogleDriveAuthorization>
  waitForSelection(requestId: string): Promise<number>
  importSelection(
    requestId: string,
    destinationUri: string,
  ): Promise<GoogleDriveImportResult>
  cancelSelection(requestId: string): Promise<void>
}
