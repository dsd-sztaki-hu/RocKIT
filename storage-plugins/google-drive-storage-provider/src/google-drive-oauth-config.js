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
  DEVELOPMENT_CLIENT_ID_ENV,
  OAUTH_BUILD_METADATA_SCHEMA_VERSION,
  PRODUCTION_CLIENT_ID_ENV,
  ROCKIT_BUILD_MODE_ENV,
} = require('./google-drive-oauth-build-constants')

const BUILD_METADATA_PATH = path.join(__dirname, 'google-drive-oauth-build.json')
const RUNTIME_CLIENT_SECRET_ENV = 'ROCKIT_GOOGLE_OAUTH_WEB_CLIENT_SECRET'
const WEB_REDIRECT_URI_ENV = 'ROCKIT_GOOGLE_OAUTH_WEB_REDIRECT_URI'
const WEB_CALLBACK_PORT_ENV = 'ROCKIT_GOOGLE_OAUTH_WEB_CALLBACK_PORT'
const ISOLATED_INSTANCE_ID_ENV = 'ROCKIT_BROWSER_ISOLATED_INSTANCE_ID'

function resolveGoogleDriveOAuthConfig({
  buildMetadata,
  environment = process.env,
} = {}) {
  const metadata = validateBuildMetadata(buildMetadata ?? loadBuildMetadata())
  if (!metadata.clientId) {
    throw new Error(`${DEVELOPMENT_CLIENT_ID_ENV} is required to connect Google Drive in a browser development build.`)
  }
  const clientSecret = environment[RUNTIME_CLIENT_SECRET_ENV]?.trim()
  const redirectUri = environment[WEB_REDIRECT_URI_ENV]?.trim()
  const isolatedInstanceId = environment[ISOLATED_INSTANCE_ID_ENV]?.trim()
  const callbackPortValue = environment[WEB_CALLBACK_PORT_ENV]?.trim()
  const callbackPort = Number(callbackPortValue)
  const missing = [
    ...(!clientSecret ? [RUNTIME_CLIENT_SECRET_ENV] : []),
    ...(!redirectUri ? [WEB_REDIRECT_URI_ENV] : []),
    ...(!callbackPortValue ? [WEB_CALLBACK_PORT_ENV] : []),
    ...(!isolatedInstanceId ? [ISOLATED_INSTANCE_ID_ENV] : []),
  ]
  if (missing.length) {
    throw new Error(`Browser Google Drive requires ${missing.join(', ')} in the isolated user instance.`)
  }
  if (!Number.isInteger(callbackPort) || callbackPort < 1 || callbackPort > 65535) {
    throw new Error(`${WEB_CALLBACK_PORT_ENV} must be a port number from 1 to 65535.`)
  }
  let url
  try {
    url = new URL(redirectUri)
  } catch {
    throw new Error(`${WEB_REDIRECT_URI_ENV} must be an HTTPS URL with a callback path.`)
  }
  if (
    url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
    url.pathname === '/' || url.pathname.endsWith('/')
  ) {
    throw new Error(`${WEB_REDIRECT_URI_ENV} must be an HTTPS URL with a callback path.`)
  }
  return Object.freeze({
    ...metadata,
    clientSecret,
    redirectUri,
    callbackPort,
    isolatedInstanceId,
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
    clientType: 'web',
    clientId: '',
    clientIdSource: 'unconfigured-development',
    clientIdFingerprint: '',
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
  if (metadata.clientType !== 'web') {
    throw new Error('Google Drive OAuth build metadata must use a Web application client.')
  }
  if (typeof metadata.clientId !== 'string' || (!metadata.clientId && metadata.build === 'production')) {
    throw new Error('Google Drive OAuth build metadata has no production Web client ID.')
  }
  if (
    typeof metadata.clientIdSource !== 'string' ||
    typeof metadata.clientIdFingerprint !== 'string' ||
    metadata.clientIdFingerprint !== (metadata.clientId ? fingerprint(metadata.clientId) : '')
  ) {
    throw new Error('Google Drive OAuth build metadata client ID fingerprint is invalid.')
  }
  return {
    schemaVersion: metadata.schemaVersion,
    build: metadata.build,
    clientType: metadata.clientType,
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
  WEB_REDIRECT_URI_ENV,
  WEB_CALLBACK_PORT_ENV,
  ISOLATED_INSTANCE_ID_ENV,
  loadBuildMetadata,
  resolveGoogleDriveOAuthConfig,
}
