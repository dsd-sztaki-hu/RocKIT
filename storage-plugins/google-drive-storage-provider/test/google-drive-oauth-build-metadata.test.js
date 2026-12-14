// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const {
  clientIdFingerprint,
  createOAuthBuildMetadata,
  writeOAuthBuildMetadata,
} = require('../scripts/generate-oauth-build-metadata')
const {
  BUILD_ENV,
  DEVELOPMENT_CLIENT_ID_ENV,
  PRODUCTION_CLIENT_ID_ENV,
  ROCKIT_BUILD_MODE_ENV,
} = require('../src/google-drive-oauth-build-constants')

const DEVELOPMENT_CLIENT_ID = '12345-development.apps.googleusercontent.com'
const PRODUCTION_CLIENT_ID = '67890-production.apps.googleusercontent.com'

describe('Google Drive OAuth build metadata', () => {
  test('leaves browser development OAuth unconfigured without a Web client', () => {
    const metadata = createOAuthBuildMetadata({})

    assert.equal(metadata.schemaVersion, 2)
    assert.equal(metadata.provider, 'google-drive')
    assert.equal(metadata.build, 'development')
    assert.equal(metadata.clientType, 'web')
    assert.equal(metadata.clientId, '')
    assert.equal(metadata.clientIdSource, 'unconfigured-development')
    assert.equal(metadata.clientIdFingerprint, '')
    assert.equal(Object.isFrozen(metadata), true)
  })

  test('uses the configured development public client', () => {
    const metadata = createOAuthBuildMetadata({
      [DEVELOPMENT_CLIENT_ID_ENV]: ` ${DEVELOPMENT_CLIENT_ID} `,
    })

    assert.equal(metadata.build, 'development')
    assert.equal(metadata.clientId, DEVELOPMENT_CLIENT_ID)
    assert.equal(metadata.clientIdSource, DEVELOPMENT_CLIENT_ID_ENV)
  })

  test('requires a separate production Web client ID', () => {
    assert.throws(
      () => createOAuthBuildMetadata({ [ROCKIT_BUILD_MODE_ENV]: 'production' }),
      new RegExp(PRODUCTION_CLIENT_ID_ENV),
    )

    const metadata = createOAuthBuildMetadata({
      [ROCKIT_BUILD_MODE_ENV]: 'production',
      [PRODUCTION_CLIENT_ID_ENV]: PRODUCTION_CLIENT_ID,
    })
    assert.equal(metadata.build, 'production')
    assert.equal(metadata.clientType, 'web')
    assert.equal(metadata.clientId, PRODUCTION_CLIENT_ID)
    assert.equal(metadata.clientIdSource, PRODUCTION_CLIENT_ID_ENV)
  })

  test('supports the provider override and rejects invalid configuration', () => {
    assert.equal(
      createOAuthBuildMetadata({
        [ROCKIT_BUILD_MODE_ENV]: 'development',
        [BUILD_ENV]: 'production',
        [PRODUCTION_CLIENT_ID_ENV]: PRODUCTION_CLIENT_ID,
      }).build,
      'production',
    )
    assert.throws(
      () => createOAuthBuildMetadata({ [BUILD_ENV]: 'preview' }),
      /development.*production/,
    )
    assert.throws(
      () =>
        createOAuthBuildMetadata({
          [DEVELOPMENT_CLIENT_ID_ENV]: 'not-a-google-client',
        }),
      /Google OAuth client ID/,
    )
  })

  test('writes diagnostic metadata without copying secret variables', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-oauth-build-'))
    const outputPath = path.join(directory, 'metadata.json')
    try {
      const metadata = createOAuthBuildMetadata({
        [ROCKIT_BUILD_MODE_ENV]: 'production',
        [PRODUCTION_CLIENT_ID_ENV]: PRODUCTION_CLIENT_ID,
        ROCKIT_GOOGLE_OAUTH_WEB_CLIENT_SECRET: 'must-not-be-packaged',
      })
      writeOAuthBuildMetadata(metadata, outputPath)
      const serialized = fs.readFileSync(outputPath, 'utf8')

      assert.deepEqual(JSON.parse(serialized), metadata)
      assert.equal(serialized.includes('must-not-be-packaged'), false)
      assert.equal(serialized.toLowerCase().includes('secret'), false)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})
