// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { readdirSync, readFileSync, statSync } from 'node:fs'
import * as path from 'node:path'
import * as ts from 'typescript'
import { RemoteStorageLocalizationContribution } from '../src/node/remote-storage-localization-contribution'

interface LocalizedText {
  key: string
  english: string | undefined
  file: string
}

const extensionRoot = path.resolve(__dirname, '..')
const repositoryRoot = path.resolve(extensionRoot, '../..')
const remoteCatalogPath = path.join(extensionRoot, 'i18n/nls.hu.json')
const sharedCatalogPath = path.join(
  repositoryRoot,
  'theia-extensions/rockit-theia-overrides/i18n/nls.hu.json',
)

const sourceFiles = (root: string): string[] => {
  const files: string[] = []
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory)) {
      const target = path.join(directory, entry)
      if (statSync(target).isDirectory()) {
        visit(target)
      } else if (/\.tsx?$/.test(entry)) {
        files.push(target)
      }
    }
  }
  visit(root)
  return files
}

const collectLocalizedText = (files: readonly string[]): LocalizedText[] => {
  const localized: LocalizedText[] = []
  for (const file of files) {
    const source = ts.createSourceFile(
      file,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    )
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'localize' &&
        node.arguments.length >= 2
      ) {
        const [keyNode, englishNode] = node.arguments
        if (
          (ts.isStringLiteral(keyNode) || ts.isNoSubstitutionTemplateLiteral(keyNode)) &&
          keyNode.text.startsWith('rockit/remoteStorage/')
        ) {
          localized.push({
            key: keyNode.text.slice('rockit/remoteStorage/'.length),
            english:
              ts.isStringLiteral(englishNode) ||
              ts.isNoSubstitutionTemplateLiteral(englishNode)
                ? englishNode.text
                : undefined,
            file,
          })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return localized
}

const remoteStorageFiles = sourceFiles(path.join(extensionRoot, 'src'))
const consumerFiles = sourceFiles(
  path.join(repositoryRoot, 'theia-extensions/save-ro-crate/src'),
)
const localizedText = collectLocalizedText([...remoteStorageFiles, ...consumerFiles])
const localizedByKey = new Map(localizedText.map((entry) => [entry.key, entry]))
const remoteCatalog = JSON.parse(readFileSync(remoteCatalogPath, 'utf8')) as {
  rockit?: { remoteStorage?: Record<string, string> }
}
const hungarian = remoteCatalog.rockit?.remoteStorage ?? {}

describe('Remote storage localization', () => {
  test('translates desktop Drive save feedback and the editor error prefix', () => {
    const catalog = JSON.parse(readFileSync(remoteCatalogPath, 'utf8'))
    const source = readFileSync(path.join(extensionRoot,
      'src/electron-browser/desktop-drive-merge-contribution.ts'), 'utf8')
    const keys = [...source.matchAll(/rockit\/driveDesktop\/(\w+)/g)].map(match => match[1])
    expect(keys.length).toBeGreaterThan(10)
    expect(Object.keys(catalog.rockit.driveDesktop).sort()).toEqual([...new Set(keys)].sort())
    for (const key of keys) {
      expect(catalog.rockit.driveDesktop[key]).toEqual(expect.any(String))
      expect(catalog.rockit.driveDesktop[key]).not.toMatch(/\bfolder\b/)
    }
    const shared = JSON.parse(readFileSync(sharedCatalogPath, 'utf8'))
    expect(shared.rockit.roCrateEditor.saveFailed).toContain('{0}')
  })

  test('owns every English and Hungarian remote-storage string', () => {
    expect(localizedByKey.size).toBeGreaterThan(90)
    for (const { key, english, file } of localizedByKey.values()) {
      expect({ key, file, english }).toEqual({
        key,
        file,
        english: expect.any(String),
      })
      expect(english?.trim()).not.toBe('')
      expect(hungarian[key]).toEqual(expect.any(String))
      expect(hungarian[key].trim()).not.toBe('')
    }
    expect(Object.keys(hungarian).sort()).toEqual([...localizedByKey.keys()].sort())
  })

  test('keeps provider-neutral review localization free of Google wording', () => {
    const genericFiles = remoteStorageFiles.filter((file) =>
      /remote-(?:changes|storage)-(?!frontend-module)/.test(path.basename(file)),
    )
    const genericText = collectLocalizedText(genericFiles)
    expect(genericText.length).toBeGreaterThan(40)
    for (const { key, english } of genericText) {
      expect(key).not.toMatch(/^googleDrive/)
      expect(english).not.toMatch(/Google Drive|\bDrive\b/)
      expect(hungarian[key]).not.toMatch(/Google Drive|\bDrive\b/)
    }
  })

  test('leaves only generic local-source strings in the shared data-source catalog', () => {
    const sharedCatalog = JSON.parse(readFileSync(sharedCatalogPath, 'utf8')) as {
      rockit?: {
        dataSources?: Record<string, string>
        remoteStorage?: Record<string, string>
        saveRoCrate?: Record<string, string>
      }
    }
    expect(Object.keys(sharedCatalog.rockit?.dataSources ?? {}).sort()).toEqual([
      'addDataSourceMenu',
      'addLocalFolderDataSource',
      'chooseDataSourceType',
      'localFolderDataSource',
      'localFolderDataSourceDescription',
    ])
    expect(sharedCatalog.rockit?.remoteStorage).toBeUndefined()
    expect(
      Object.keys(sharedCatalog.rockit?.saveRoCrate ?? {}).filter((key) =>
        key.includes('GoogleDrive'),
      ),
    ).toEqual([])
  })

  test('registers the extension-owned Hungarian catalog', async () => {
    const registerLocalizationFromRequire = jest.fn()
    await new RemoteStorageLocalizationContribution().registerLocalizations({
      registerLocalizationFromRequire,
    } as never)

    expect(registerLocalizationFromRequire).toHaveBeenCalledWith('hu', remoteCatalog)
  })
})
