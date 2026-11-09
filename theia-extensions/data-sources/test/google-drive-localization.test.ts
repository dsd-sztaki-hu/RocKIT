// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { readFileSync } from 'fs'
import * as path from 'path'

const sourceFiles = [
  'src/browser/data-sources-contribution.ts',
  'src/browser/google-drive-auth-service.ts',
  'src/browser/google-drive-changes-contribution.ts',
  'src/browser/google-drive-changes-review-service.ts',
  'src/browser/google-drive-changes-widget.tsx',
  'src/browser/google-drive-file-system-provider.ts',
  'src/browser/google-drive-remote-change-monitor.ts',
  'src/browser/google-drive-status-bar-contribution.ts',
  'src/browser/google-drive-workspace-service.ts',
  'src/node/google-drive-oauth-server.ts',
]

const saveSourceFiles = [
  '../save-ro-crate/src/browser/ro-crate-persistence-service.ts',
  '../save-ro-crate/src/browser/save-ro-crate-contribution.ts',
]

const collectKeys = (files: readonly string[], pattern: RegExp): Set<string> => {
  const keys = new Set<string>()
  for (const relativePath of files) {
    const source = readFileSync(path.resolve(__dirname, '..', relativePath), 'utf8')
    let match: RegExpExecArray | null
    while ((match = pattern.exec(source)) !== null) {
      keys.add(match[1])
    }
  }
  return keys
}

const expectLocalized = (
  keys: ReadonlySet<string>,
  localized: Record<string, string>,
): void => {
  for (const key of keys) {
    expect(localized[key]).toEqual(expect.any(String))
    expect(localized[key].trim()).not.toBe('')
  }
}

describe('Google Drive localization', () => {
  test('provides Hungarian text for every Drive localization key', () => {
    const catalog = JSON.parse(
      readFileSync(
        path.resolve(__dirname, '../../rockit-theia-overrides/i18n/nls.hu.json'),
        'utf8',
      ),
    ) as {
      rockit?: {
        dataSources?: Record<string, string>
        saveRoCrate?: Record<string, string>
      }
    }
    const localized = catalog.rockit?.dataSources ?? {}
    const usedKeys = collectKeys(
      sourceFiles,
      /rockit\/dataSources\/([A-Za-z0-9]+)/g,
    )

    expect(usedKeys.size).toBeGreaterThan(20)
    expectLocalized(usedKeys, localized)
  })

  test('provides Hungarian text for Google Drive save feedback', () => {
    const catalog = JSON.parse(
      readFileSync(
        path.resolve(__dirname, '../../rockit-theia-overrides/i18n/nls.hu.json'),
        'utf8',
      ),
    ) as { rockit?: { saveRoCrate?: Record<string, string> } }
    const usedKeys = collectKeys(
      saveSourceFiles,
      /rockit\/saveRoCrate\/([A-Za-z0-9]+)/g,
    )

    expect(usedKeys.size).toBeGreaterThan(10)
    expectLocalized(usedKeys, catalog.rockit?.saveRoCrate ?? {})
  })
})
