#!/usr/bin/env node

// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { bundledPluginsForTarget, readTarget } = require('./bundled-plugin-targets')

const repositoryRoot = path.resolve(__dirname, '..')
const rootManifest = JSON.parse(
  fs.readFileSync(path.join(repositoryRoot, 'package.json'), 'utf8'),
)
const target = readTarget()
const bundledPlugins = bundledPluginsForTarget(rootManifest, target)
const buildMode = process.argv.includes('--production')
  ? 'production'
  : process.argv.includes('--development')
    ? 'development'
    : process.env.ROCKIT_BUILD_MODE || 'development'
if (target === 'browser' && buildMode === 'production') {
  throw new Error(
    'Hosted browser production Drive requires an authenticated, isolated backend per user; production packaging remains blocked until that deployment is implemented and tested.',
  )
}
const buildEnvironment = {
  ...process.env,
  ROCKIT_BUILD_MODE: buildMode,
  ROCKIT_BUILD_TARGET: target,
  ROCKIT_GOOGLE_OAUTH_BUILD: buildMode,
}

function getOutputDirectory(configuredSource) {
  const relativeSource = path.relative(
    repositoryRoot,
    path.resolve(repositoryRoot, configuredSource),
  )
  const [collection] = relativeSource.split(path.sep)
  if (collection !== 'repository-plugins' && collection !== 'storage-plugins') {
    return path.join(repositoryRoot, 'dist', 'bundled-plugins')
  }
  return path.join(repositoryRoot, 'dist', collection)
}

for (const [expectedId, configuredSource] of Object.entries(bundledPlugins)) {
  if (typeof configuredSource !== 'string') {
    throw new Error(
      `Bundled plugin '${expectedId}' must be configured with a source directory.`,
    )
  }

  const source = path.resolve(repositoryRoot, configuredSource)
  const manifestPath = path.join(source, 'package.json')
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Bundled plugin manifest is missing: ${manifestPath}`)
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  const actualId = `${manifest.publisher}.${manifest.name}`
  if (actualId !== expectedId) {
    throw new Error(
      `Configured plugin id '${expectedId}' does not match manifest id '${actualId}'.`,
    )
  }

  if (!manifest.scripts?.['package:vsix']) {
    throw new Error(`Bundled plugin '${actualId}' does not define a package:vsix script.`)
  }

  const outputDirectory = getOutputDirectory(configuredSource)
  fs.mkdirSync(outputDirectory, { recursive: true })
  const output = path.join(outputDirectory, `${actualId}-${manifest.version}.vsix`)
  const yarnArguments = ['run', 'package:vsix', '--out', output]
  const command = process.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' : 'yarn'
  const commandArguments =
    process.platform === 'win32'
      ? ['/d', '/c', 'yarn.cmd', ...yarnArguments]
      : yarnArguments
  const result = spawnSync(command, commandArguments, {
    cwd: source,
    encoding: 'utf8',
    env: buildEnvironment,
    stdio: 'inherit',
  })

  if (result.error || result.status !== 0) {
    throw result.error || new Error(`Failed to package bundled plugin '${actualId}'.`)
  }

  for (const file of fs.readdirSync(outputDirectory)) {
    const isSamePlugin = file.includes(`.${manifest.name}-`) && file.endsWith('.vsix')
    if (isSamePlugin && file !== path.basename(output)) {
      fs.rmSync(path.join(outputDirectory, file), { force: true })
    }
  }
}
