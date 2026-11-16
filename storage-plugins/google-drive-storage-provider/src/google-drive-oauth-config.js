// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const {
  BUILD_ENV,
  DEVELOPMENT_CLIENT_ID,
  DEVELOPMENT_CLIENT_ID_ENV,
  OAUTH_BUILD_METADATA_SCHEMA_VERSION,
  PRODUCTION_CLIENT_ID_ENV,
  ROCKIT_BUILD_MODE_ENV,
} = require('./google-drive-oauth-build-constants')

const BUILD_METADATA_PATH = path.join(__dirname, 'google-drive-oauth-build.json')
const RUNTIME_CLIENT_SECRET_ENV = 'ROCKIT_GOOGLE_OAUTH_CLIENT_SECRET'

function resolveGoogleDriveOAuthConfig({
  buildMetadata,
  environment = process.env,
} = {}) {
  const metadata = validateBuildMetadata(buildMetadata ?? loadBuildMetadata())
  const clientSecret = environment[RUNTIME_CLIENT_SECRET_ENV]?.trim()
  return Object.freeze({
    ...metadata,
    ...(clientSecret ? { clientSecret } : {}),
  })
}

function loadBuildMetadata(metadataPath = BUILD_METADATA_PATH) {
  if (!fs.existsSync(metadataPath)) {
    return createDevelopmentFallbackMetadata()
  }
  try {
    return JSON.parse(fs.readFileSync(metadataPath, 'utf8'))
  } catch (error) {
    throw new Error(`Could not read Google Drive OAuth build metadata: ${error.message}`)
  }
}

function createDevelopmentFallbackMetadata() {
  return {
    schemaVersion: OAUTH_BUILD_METADATA_SCHEMA_VERSION,
    provider: 'google-drive',
    build: 'development',
    clientId: DEVELOPMENT_CLIENT_ID,
    clientIdSource: 'packaged-development-default',
    clientIdFingerprint: fingerprint(DEVELOPMENT_CLIENT_ID),
  }
}

function validateBuildMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object') {
    throw new Error('Google Drive OAuth build metadata is missing.')
  }
  if (metadata.schemaVersion !== OAUTH_BUILD_METADATA_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported Google Drive OAuth build metadata schema '${String(metadata.schemaVersion)}'.`,
    )
  }
  if (metadata.provider !== 'google-drive') {
    throw new Error('Google Drive OAuth build metadata has the wrong provider.')
  }
  if (metadata.build !== 'development' && metadata.build !== 'production') {
    throw new Error('Google Drive OAuth build metadata has an invalid build mode.')
  }
  if (typeof metadata.clientId !== 'string' || !metadata.clientId.trim()) {
    throw new Error('Google Drive OAuth build metadata has no public client ID.')
  }
  if (
    typeof metadata.clientIdSource !== 'string' ||
    typeof metadata.clientIdFingerprint !== 'string' ||
    metadata.clientIdFingerprint !== fingerprint(metadata.clientId)
  ) {
    throw new Error('Google Drive OAuth build metadata client ID fingerprint is invalid.')
  }
  return {
    schemaVersion: metadata.schemaVersion,
    build: metadata.build,
    clientId: metadata.clientId,
    clientIdSource: metadata.clientIdSource,
    clientIdFingerprint: metadata.clientIdFingerprint,
  }
}

function fingerprint(clientId) {
  return `sha256:${createHash('sha256').update(clientId).digest('hex').slice(0, 16)}`
}

module.exports = {
  BUILD_ENV,
  BUILD_METADATA_PATH,
  DEVELOPMENT_CLIENT_ID_ENV,
  PRODUCTION_CLIENT_ID_ENV,
  ROCKIT_BUILD_MODE_ENV,
  RUNTIME_CLIENT_SECRET_ENV,
  loadBuildMetadata,
  resolveGoogleDriveOAuthConfig,
}
