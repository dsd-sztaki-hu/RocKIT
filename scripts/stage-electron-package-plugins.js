#!/usr/bin/env node

// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const fs = require('node:fs')
const path = require('node:path')
const { bundledPluginsForTarget } = require('./bundled-plugin-targets')

const repositoryRoot = path.resolve(__dirname, '..')
const manifest = JSON.parse(fs.readFileSync(path.join(repositoryRoot, 'package.json'), 'utf8'))
const sourceRoot = path.join(repositoryRoot, manifest.theiaPluginsDir || 'plugins')
const outputRoot = path.join(repositoryRoot, 'dist', 'electron-plugins')
const temporaryRoot = `${outputRoot}.tmp-${process.pid}`
const allowedIds = new Set([
  ...Object.keys(manifest.theiaPlugins || {}),
  ...Object.keys(bundledPluginsForTarget(manifest, 'electron')),
])
const browserOnlyIds = new Set(Object.keys(manifest.rockitBrowserPlugins || {}))

for (const pluginId of browserOnlyIds) {
  if (allowedIds.has(pluginId)) {
    throw new Error(`Browser-only plugin '${pluginId}' cannot enter the Electron package.`)
  }
}

fs.mkdirSync(path.dirname(outputRoot), { recursive: true })
fs.rmSync(temporaryRoot, { recursive: true, force: true })
try {
  fs.mkdirSync(temporaryRoot)
  for (const pluginId of allowedIds) {
    const source = path.join(sourceRoot, pluginId)
    if (!fs.statSync(source, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`Required Electron plugin is missing: ${source}`)
    }
    fs.cpSync(source, path.join(temporaryRoot, pluginId), { recursive: true })
  }
  fs.rmSync(outputRoot, { recursive: true, force: true })
  fs.renameSync(temporaryRoot, outputRoot)
} catch (error) {
  fs.rmSync(temporaryRoot, { recursive: true, force: true })
  throw error
}

process.stdout.write(
  `Staged ${allowedIds.size} Electron plugins without browser-only providers.\n`,
)
