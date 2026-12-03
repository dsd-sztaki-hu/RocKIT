// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import * as path from 'node:path'

interface PackageManifest {
  name: string
  dependencies?: Record<string, string>
}

interface WorkspacePackage {
  directory: string
  manifest: PackageManifest
}

const repositoryRoot = path.resolve(__dirname, '../../..')

const readManifest = (relativeDirectory: string): PackageManifest =>
  JSON.parse(
    readFileSync(path.join(repositoryRoot, relativeDirectory, 'package.json'), 'utf8'),
  ) as PackageManifest

const workspacePackages = (): WorkspacePackage[] => {
  const root = JSON.parse(
    readFileSync(path.join(repositoryRoot, 'package.json'), 'utf8'),
  ) as { workspaces: string[] }
  const directories = new Set<string>()
  for (const workspace of root.workspaces) {
    if (workspace.endsWith('/*')) {
      const parent = workspace.slice(0, -2)
      for (const entry of readdirSync(path.join(repositoryRoot, parent), {
        withFileTypes: true,
      })) {
        if (entry.isDirectory()) {
          const directory = path.join(parent, entry.name)
          if (existsSync(path.join(repositoryRoot, directory, 'package.json'))) {
            directories.add(directory)
          }
        }
      }
    } else if (existsSync(path.join(repositoryRoot, workspace, 'package.json'))) {
      directories.add(workspace)
    }
  }
  return Array.from(directories, (directory) => ({
    directory,
    manifest: readManifest(directory),
  }))
}

const sourceText = (relativeDirectory: string): string => {
  const root = path.join(repositoryRoot, relativeDirectory)
  const files: string[] = []
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory)) {
      const target = path.join(directory, entry)
      if (statSync(target).isDirectory()) {
        visit(target)
      } else if (
        /\.(?:ts|tsx)$/.test(entry) &&
        !/\.(?:spec|test)\.(?:ts|tsx)$/.test(entry)
      ) {
        files.push(target)
      }
    }
  }
  visit(root)
  return files.map((file) => readFileSync(file, 'utf8')).join('\n')
}

const dependencyCycles = (packages: readonly WorkspacePackage[]): string[][] => {
  const packageNames = new Set(packages.map(({ manifest }) => manifest.name))
  const graph = new Map(
    packages.map(({ manifest }) => [
      manifest.name,
      Object.keys(manifest.dependencies ?? {}).filter((name) => packageNames.has(name)),
    ]),
  )
  const active = new Set<string>()
  const complete = new Set<string>()
  const stack: string[] = []
  const cycles: string[][] = []
  const visit = (name: string): void => {
    if (active.has(name)) {
      cycles.push([...stack.slice(stack.indexOf(name)), name])
      return
    }
    if (complete.has(name)) {
      return
    }
    active.add(name)
    stack.push(name)
    for (const dependency of graph.get(name) ?? []) {
      visit(dependency)
    }
    stack.pop()
    active.delete(name)
    complete.add(name)
  }
  for (const name of graph.keys()) {
    visit(name)
  }
  return cycles
}

describe('remote-storage package boundaries', () => {
  test('keeps the workspace runtime dependency graph acyclic', () => {
    expect(dependencyCycles(workspacePackages())).toEqual([])
  })

  test('keeps data-sources provider-neutral and dependency-light', () => {
    const dependencies = readManifest('theia-extensions/data-sources').dependencies
    expect(dependencies).toEqual({
      '@theia/core': '1.76.0',
      '@theia/filesystem': '1.76.0',
      '@theia/workspace': '1.76.0',
    })

    const source = [
      'browser', 'common',
    ].map((part) => sourceText(`theia-extensions/data-sources/src/${part}`)).join('\n')
    expect(source).not.toMatch(/Google Drive|gdrive|remote-storage|save-ro-crate/)
  })

  test('exposes remote save coordination through the public package API', () => {
    const dependencies = readManifest('theia-extensions/save-ro-crate').dependencies
    expect(dependencies?.['remote-storage']).toBe('1.0.0')
    expect(dependencies?.['data-sources']).toBeUndefined()

    const source = sourceText('theia-extensions/save-ro-crate/src')
    expect(source).toContain("from 'remote-storage/lib/browser/remote-storage-save-api'")
    expect(source).not.toMatch(
      /remote-storage\/lib\/(?:common|browser)\/(?!remote-storage-save-api)/,
    )
    expect(source).not.toMatch(/Google Drive|gdrive|GOOGLE_DRIVE/)
  })

  test('keeps file-explorer on generic data-source APIs', () => {
    const dependencies = readManifest('theia-extensions/file-explorer').dependencies
    expect(dependencies?.['data-sources']).toBe('1.0.0')
    expect(dependencies?.['remote-storage']).toBeUndefined()

    const source = sourceText('theia-extensions/file-explorer/src')
    expect(source).toContain("from 'data-sources/lib/browser'")
    expect(source).not.toMatch(/data-sources\/lib\/browser\/[a-z]/)
    expect(source).not.toMatch(/remote-storage|Google Drive|gdrive/)
  })

  test('includes remote-storage in both application compositions', () => {
    expect(readManifest('browser-app').dependencies?.['remote-storage']).toBe('1.0.0')
    expect(readManifest('electron-app').dependencies?.['remote-storage']).toBe('1.0.0')
  })

  test('keeps vendor transports and OAuth configuration out of core', () => {
    const core = [
      'browser', 'common', 'node',
    ].map((part) => sourceText(`theia-extensions/remote-storage/src/${part}`)).join('\n')
    expect(core).not.toMatch(
      /(?:from|import\s*(?:\(|)|require\s*\()\s*['"][^'"]*google-drive/i,
    )
    expect(core).not.toMatch(
      /ROCKIT_GOOGLE_OAUTH_(?:CLIENT_SECRET|BROWSER_CLIENT_SECRET)|GOOGLE_DRIVE_OAUTH_CLIENT_IDS/,
    )
    expect(
      existsSync(
        path.join(
          repositoryRoot,
          'theia-extensions/remote-storage/src/common/google-drive-oauth-protocol.ts',
        ),
      ),
    ).toBe(false)
    expect(
      existsSync(
        path.join(
          repositoryRoot,
          'theia-extensions/remote-storage/src/node/google-drive-oauth-server.ts',
        ),
      ),
    ).toBe(false)
    expect(
      existsSync(
        path.join(
          repositoryRoot,
          'theia-extensions/remote-storage/src/browser/google-drive-file-system-provider.ts',
        ),
      ),
    ).toBe(false)
  })
})
