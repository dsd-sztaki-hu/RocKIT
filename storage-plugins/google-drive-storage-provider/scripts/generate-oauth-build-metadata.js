#!/usr/bin/env node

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
} = require('../src/google-drive-oauth-build-constants')

const OUTPUT_PATH = path.resolve(__dirname, '../src/google-drive-oauth-build.json')
const CLIENT_ID_PATTERN = /^\d+-[a-z0-9_-]+\.apps\.googleusercontent\.com$/i

function clientIdFingerprint(clientId) {
  return `sha256:${createHash('sha256').update(clientId).digest('hex').slice(0, 16)}`
}

function createOAuthBuildMetadata(environment = process.env) {
  const build = resolveBuild(
    environment[BUILD_ENV] || environment[ROCKIT_BUILD_MODE_ENV] || 'development',
  )
  const environmentKey =
    build === 'production' ? PRODUCTION_CLIENT_ID_ENV : DEVELOPMENT_CLIENT_ID_ENV
  const configuredClientId = environment[environmentKey]?.trim()
  const clientId =
    configuredClientId || (build === 'development' ? DEVELOPMENT_CLIENT_ID : '')
  if (!clientId) {
    throw new Error(
      `${PRODUCTION_CLIENT_ID_ENV} must provide the public Google Desktop OAuth client ID for a production build.`,
    )
  }
  if (!CLIENT_ID_PATTERN.test(clientId)) {
    throw new Error(`${environmentKey} must be a Google OAuth client ID.`)
  }

  return Object.freeze({
    schemaVersion: OAUTH_BUILD_METADATA_SCHEMA_VERSION,
    provider: 'google-drive',
    build,
    clientId,
    clientIdSource: configuredClientId ? environmentKey : 'packaged-development-default',
    clientIdFingerprint: clientIdFingerprint(clientId),
  })
}

function resolveBuild(value) {
  const build = value.trim().toLowerCase()
  if (build !== 'development' && build !== 'production') {
    throw new Error(
      `${BUILD_ENV} or ${ROCKIT_BUILD_MODE_ENV} must be either 'development' or 'production'.`,
    )
  }
  return build
}

function writeOAuthBuildMetadata(metadata, outputPath = OUTPUT_PATH) {
  const serialized = `${JSON.stringify(metadata, null, 2)}\n`
  fs.mkdirSync(path.dirname(outputPath), { recursive: true })
  fs.writeFileSync(outputPath, serialized, { encoding: 'utf8', mode: 0o600 })
  return outputPath
}

if (require.main === module) {
  const metadata = createOAuthBuildMetadata()
  const outputPath = writeOAuthBuildMetadata(metadata)
  process.stdout.write(
    `Google Drive OAuth build: ${metadata.build} (${metadata.clientIdFingerprint}) -> ${outputPath}\n`,
  )
}

module.exports = {
  CLIENT_ID_PATTERN,
  OUTPUT_PATH,
  clientIdFingerprint,
  createOAuthBuildMetadata,
  writeOAuthBuildMetadata,
}
