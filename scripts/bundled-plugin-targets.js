// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const TARGETS = new Set(['browser', 'electron'])

function readTarget(argv = process.argv, defaultTarget = 'electron') {
  const targets = argv.filter((argument) => argument.startsWith('--target='))
  if (targets.length > 1) {
    throw new Error('Provide exactly one --target=browser or --target=electron argument.')
  }
  const target = targets.length ? targets[0].slice('--target='.length) : defaultTarget
  if (!TARGETS.has(target)) {
    throw new Error(`Unsupported plugin target '${target}'. Use browser or electron.`)
  }
  return target
}

function bundledPluginsForTarget(manifest, target) {
  if (!TARGETS.has(target)) {
    throw new Error(`Unsupported plugin target '${target}'.`)
  }
  const shared = manifest.rockitBundledPlugins || {}
  const browserOnly = manifest.rockitBrowserPlugins || {}
  for (const id of Object.keys(browserOnly)) {
    if (Object.hasOwn(shared, id)) {
      throw new Error(`Bundled plugin '${id}' is declared for both targets and browser only.`)
    }
  }
  return target === 'browser' ? { ...shared, ...browserOnly } : { ...shared }
}

module.exports = { bundledPluginsForTarget, readTarget }
