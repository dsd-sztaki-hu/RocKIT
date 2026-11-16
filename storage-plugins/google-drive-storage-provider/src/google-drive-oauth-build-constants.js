// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const OAUTH_BUILD_METADATA_SCHEMA_VERSION = 1
const ROCKIT_BUILD_MODE_ENV = 'ROCKIT_BUILD_MODE'
const BUILD_ENV = 'ROCKIT_GOOGLE_OAUTH_BUILD'
const DEVELOPMENT_CLIENT_ID_ENV = 'ROCKIT_GOOGLE_OAUTH_DEVELOPMENT_CLIENT_ID'
const PRODUCTION_CLIENT_ID_ENV = 'ROCKIT_GOOGLE_OAUTH_PRODUCTION_CLIENT_ID'
const DEVELOPMENT_CLIENT_ID =
  '26256082607-gmjiv8kc7s2rhaqqk8ombmlvf9ffbo9e.apps.googleusercontent.com'

module.exports = {
  BUILD_ENV,
  DEVELOPMENT_CLIENT_ID,
  DEVELOPMENT_CLIENT_ID_ENV,
  OAUTH_BUILD_METADATA_SCHEMA_VERSION,
  PRODUCTION_CLIENT_ID_ENV,
  ROCKIT_BUILD_MODE_ENV,
}
