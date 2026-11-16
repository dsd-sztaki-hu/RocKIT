// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { clientIdFingerprint } = require('../scripts/generate-oauth-build-metadata')
const {
  BUILD_ENV,
  DEVELOPMENT_CLIENT_ID_ENV,
  PRODUCTION_CLIENT_ID_ENV,
  ROCKIT_BUILD_MODE_ENV,
  RUNTIME_CLIENT_SECRET_ENV,
  loadBuildMetadata,
  resolveGoogleDriveOAuthConfig,
} = require('../src/google-drive-oauth-config')

const DEVELOPMENT_CLIENT_ID = '12345-development.apps.googleusercontent.com'
const PRODUCTION_CLIENT_ID = '67890-production.apps.googleusercontent.com'

function metadata(build, clientId) {
  return {
    schemaVersion: 1,
    provider: 'google-drive',
    build,
    clientId,
    clientIdSource:
      build === 'production' ? PRODUCTION_CLIENT_ID_ENV : DEVELOPMENT_CLIENT_ID_ENV,
    clientIdFingerprint: clientIdFingerprint(clientId),
  }
}

describe('Google Drive OAuth runtime configuration', () => {
  test('uses immutable generated development metadata', () => {
    const config = resolveGoogleDriveOAuthConfig({
      buildMetadata: metadata('development', DEVELOPMENT_CLIENT_ID),
    })

    assert.deepEqual(config, {
      schemaVersion: 1,
      build: 'development',
      clientId: DEVELOPMENT_CLIENT_ID,
      clientIdSource: DEVELOPMENT_CLIENT_ID_ENV,
      clientIdFingerprint: clientIdFingerprint(DEVELOPMENT_CLIENT_ID),
    })
    assert.equal(Object.isFrozen(config), true)
  })

  test('uses generated production metadata without a runtime environment variable', () => {
    assert.deepEqual(
      resolveGoogleDriveOAuthConfig({
        buildMetadata: metadata('production', PRODUCTION_CLIENT_ID),
      }),
      {
        schemaVersion: 1,
        build: 'production',
        clientId: PRODUCTION_CLIENT_ID,
        clientIdSource: PRODUCTION_CLIENT_ID_ENV,
        clientIdFingerprint: clientIdFingerprint(PRODUCTION_CLIENT_ID),
      },
    )
  })

  test('reads a client secret at runtime without adding it to build metadata', () => {
    const config = resolveGoogleDriveOAuthConfig({
      buildMetadata: metadata('development', DEVELOPMENT_CLIENT_ID),
      environment: { [RUNTIME_CLIENT_SECRET_ENV]: '  development-secret  ' },
    })

    assert.equal(config.clientSecret, 'development-secret')
    assert.equal(config.clientId, DEVELOPMENT_CLIENT_ID)
  })

  test('provides a development fallback for an unpackaged source checkout', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-oauth-config-'))
    try {
      const fallback = loadBuildMetadata(path.join(directory, 'missing.json'))
      assert.equal(fallback.build, 'development')
      assert.match(fallback.clientId, /\.apps\.googleusercontent\.com$/)
      assert.equal(fallback.clientIdSource, 'packaged-development-default')
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  test('rejects malformed, mismatched, and unreadable metadata', () => {
    assert.throws(
      () => resolveGoogleDriveOAuthConfig({ buildMetadata: { schemaVersion: 1 } }),
      /wrong provider/,
    )
    assert.throws(
      () =>
        resolveGoogleDriveOAuthConfig({
          buildMetadata: {
            ...metadata('production', PRODUCTION_CLIENT_ID),
            clientIdFingerprint: 'sha256:not-the-client',
          },
        }),
      /fingerprint/,
    )

    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-oauth-config-'))
    const invalidPath = path.join(directory, 'invalid.json')
    try {
      fs.writeFileSync(invalidPath, '{')
      assert.throws(() => loadBuildMetadata(invalidPath), /Could not read/)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  test('keeps build-time environment names available to packaging tools', () => {
    assert.equal(BUILD_ENV, 'ROCKIT_GOOGLE_OAUTH_BUILD')
    assert.equal(ROCKIT_BUILD_MODE_ENV, 'ROCKIT_BUILD_MODE')
    assert.equal(RUNTIME_CLIENT_SECRET_ENV, 'ROCKIT_GOOGLE_OAUTH_CLIENT_SECRET')
  })
})
