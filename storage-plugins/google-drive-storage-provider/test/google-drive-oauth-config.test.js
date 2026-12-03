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
  WEB_REDIRECT_URI_ENV,
  WEB_CALLBACK_PORT_ENV,
  ISOLATED_INSTANCE_ID_ENV,
  loadBuildMetadata,
  resolveGoogleDriveOAuthConfig,
} = require('../src/google-drive-oauth-config')

const DEVELOPMENT_CLIENT_ID = '12345-development.apps.googleusercontent.com'
const PRODUCTION_CLIENT_ID = '67890-production.apps.googleusercontent.com'

function metadata(build, clientId) {
  return {
    schemaVersion: 2,
    provider: 'google-drive',
    build,
    clientType: 'web',
    clientId,
    clientIdSource:
      build === 'production' ? PRODUCTION_CLIENT_ID_ENV : DEVELOPMENT_CLIENT_ID_ENV,
    clientIdFingerprint: clientIdFingerprint(clientId),
  }
}

const runtimeEnvironment = {
  [RUNTIME_CLIENT_SECRET_ENV]: 'server-only-secret',
  [WEB_REDIRECT_URI_ENV]: 'https://rockit.example.test/oauth/google-drive/callback',
  [WEB_CALLBACK_PORT_ENV]: '43123',
  [ISOLATED_INSTANCE_ID_ENV]: 'user-instance-1',
}

describe('Google Drive OAuth runtime configuration', () => {
  test('uses immutable generated development metadata', () => {
    const config = resolveGoogleDriveOAuthConfig({
      buildMetadata: metadata('development', DEVELOPMENT_CLIENT_ID),
      environment: runtimeEnvironment,
    })

    assert.deepEqual(config, {
      schemaVersion: 2,
      build: 'development',
      clientType: 'web',
      clientId: DEVELOPMENT_CLIENT_ID,
      clientIdSource: DEVELOPMENT_CLIENT_ID_ENV,
      clientIdFingerprint: clientIdFingerprint(DEVELOPMENT_CLIENT_ID),
      clientSecret: 'server-only-secret',
      redirectUri: runtimeEnvironment[WEB_REDIRECT_URI_ENV],
      callbackPort: 43123,
      isolatedInstanceId: 'user-instance-1',
    })
    assert.equal(Object.isFrozen(config), true)
  })

  test('uses generated production metadata without a runtime environment variable', () => {
    assert.deepEqual(
      resolveGoogleDriveOAuthConfig({
        buildMetadata: metadata('production', PRODUCTION_CLIENT_ID),
        environment: runtimeEnvironment,
      }),
      {
        schemaVersion: 2,
        build: 'production',
        clientType: 'web',
        clientId: PRODUCTION_CLIENT_ID,
        clientIdSource: PRODUCTION_CLIENT_ID_ENV,
        clientIdFingerprint: clientIdFingerprint(PRODUCTION_CLIENT_ID),
        clientSecret: 'server-only-secret',
        redirectUri: runtimeEnvironment[WEB_REDIRECT_URI_ENV],
        callbackPort: 43123,
        isolatedInstanceId: 'user-instance-1',
      },
    )
  })

  test('reads a client secret at runtime without adding it to build metadata', () => {
    const config = resolveGoogleDriveOAuthConfig({
      buildMetadata: metadata('development', DEVELOPMENT_CLIENT_ID),
      environment: { ...runtimeEnvironment, [RUNTIME_CLIENT_SECRET_ENV]: '  development-secret  ' },
    })

    assert.equal(config.clientSecret, 'development-secret')
    assert.equal(config.clientId, DEVELOPMENT_CLIENT_ID)
  })

  test('provides a development fallback for an unpackaged source checkout', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-oauth-config-'))
    try {
      const fallback = loadBuildMetadata(path.join(directory, 'missing.json'))
      assert.equal(fallback.build, 'development')
      assert.equal(fallback.clientType, 'web')
      assert.equal(fallback.clientId, '')
      assert.equal(fallback.clientIdSource, 'unconfigured-development')
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  test('rejects malformed, mismatched, and unreadable metadata', () => {
    assert.throws(
      () => resolveGoogleDriveOAuthConfig({ buildMetadata: { schemaVersion: 2 } }),
      /wrong provider/,
    )
    assert.throws(
      () =>
        resolveGoogleDriveOAuthConfig({
          buildMetadata: {
            ...metadata('production', PRODUCTION_CLIENT_ID),
            clientIdFingerprint: 'sha256:not-the-client',
          },
          environment: runtimeEnvironment,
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

  test('rejects missing per-user hosting configuration and unsafe redirects', () => {
    assert.throws(
      () => resolveGoogleDriveOAuthConfig({
        buildMetadata: metadata('production', PRODUCTION_CLIENT_ID),
        environment: {},
      }),
      error => {
        assert.match(error.message, /isolated user instance/)
        for (const name of [RUNTIME_CLIENT_SECRET_ENV, WEB_REDIRECT_URI_ENV, WEB_CALLBACK_PORT_ENV, ISOLATED_INSTANCE_ID_ENV]) {
          assert.ok(error.message.includes(name))
        }
        return true
      },
    )
    assert.throws(
      () => resolveGoogleDriveOAuthConfig({
        buildMetadata: metadata('production', PRODUCTION_CLIENT_ID),
        environment: { ...runtimeEnvironment, [WEB_CALLBACK_PORT_ENV]: '', [ISOLATED_INSTANCE_ID_ENV]: '' },
      }),
      error => {
        assert.match(error.message, new RegExp(WEB_CALLBACK_PORT_ENV))
        assert.match(error.message, new RegExp(ISOLATED_INSTANCE_ID_ENV))
        assert.doesNotMatch(error.message, new RegExp(RUNTIME_CLIENT_SECRET_ENV))
        assert.doesNotMatch(error.message, new RegExp(WEB_REDIRECT_URI_ENV))
        return true
      },
    )
    assert.throws(
      () => resolveGoogleDriveOAuthConfig({
        buildMetadata: metadata('production', PRODUCTION_CLIENT_ID),
        environment: { ...runtimeEnvironment, [WEB_CALLBACK_PORT_ENV]: 'not-a-port' },
      }),
      /must be a port number from 1 to 65535/,
    )
    assert.throws(
      () => resolveGoogleDriveOAuthConfig({
        buildMetadata: metadata('production', PRODUCTION_CLIENT_ID),
        environment: { ...runtimeEnvironment, [WEB_REDIRECT_URI_ENV]: 'http://example.test/oauth/google-drive/callback' },
      }),
      /HTTPS URL/,
    )
  })

  test('accepts a deployment-specific HTTPS callback path', () => {
    const redirectUri = 'https://rockit.example.test/auth/drive/return'
    const config = resolveGoogleDriveOAuthConfig({
      buildMetadata: metadata('production', PRODUCTION_CLIENT_ID),
      environment: { ...runtimeEnvironment, [WEB_REDIRECT_URI_ENV]: redirectUri },
    })
    assert.equal(config.redirectUri, redirectUri)
  })

  test('keeps build-time environment names available to packaging tools', () => {
    assert.equal(BUILD_ENV, 'ROCKIT_GOOGLE_OAUTH_BUILD')
    assert.equal(ROCKIT_BUILD_MODE_ENV, 'ROCKIT_BUILD_MODE')
    assert.equal(RUNTIME_CLIENT_SECRET_ENV, 'ROCKIT_GOOGLE_OAUTH_WEB_CLIENT_SECRET')
  })
})
