// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { readFileSync } from 'node:fs'
import * as path from 'node:path'

const sourceFiles = [
  'src/browser/ro-crate-persistence-service.ts',
  'src/browser/save-ro-crate-contribution.ts',
]

describe('Save RO-Crate localization', () => {
  test('provides Hungarian text for every save feedback key', () => {
    const catalog = JSON.parse(
      readFileSync(
        path.resolve(__dirname, '../../rockit-theia-overrides/i18n/nls.hu.json'),
        'utf8',
      ),
    ) as { rockit?: { saveRoCrate?: Record<string, string> } }
    const usedKeys = new Set<string>()
    const pattern = /rockit\/saveRoCrate\/([A-Za-z0-9]+)/g
    for (const relativePath of sourceFiles) {
      const source = readFileSync(path.resolve(__dirname, '..', relativePath), 'utf8')
      let match: RegExpExecArray | null
      while ((match = pattern.exec(source)) !== null) {
        usedKeys.add(match[1])
      }
    }

    expect(usedKeys.size).toBeGreaterThan(10)
    const localized = catalog.rockit?.saveRoCrate ?? {}
    for (const key of usedKeys) {
      expect(localized[key]).toEqual(expect.any(String))
      expect(localized[key].trim()).not.toBe('')
    }
  })
})
