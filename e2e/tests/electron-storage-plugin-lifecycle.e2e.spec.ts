// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { cp, readFile, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import type { ElectronApplication, Page } from '@playwright/test'
import { expect, test } from '../support/electron-app'

const repositoryRoot = path.resolve(__dirname, '..', '..')
const pluginId = 'SZTAKI-DSD.google-drive-storage-provider'
const pluginSource = path.join(
  repositoryRoot,
  'storage-plugins',
  'google-drive-storage-provider',
)
const packagedPluginEntries = new Set([
  'package.json',
  'extension.js',
  'src',
  'README.md',
  'PRODUCTION-OAUTH.md',
])

const copyDrivePlugin = async (target: string): Promise<void> => {
  await cp(pluginSource, target, {
    recursive: true,
    filter: (source) => {
      const relative = path.relative(pluginSource, source)
      return !relative || packagedPluginEntries.has(relative.split(path.sep)[0])
    },
  })
}

const googleDriveCommands = async (page: Page): Promise<string[]> => {
  const palette = page.locator('.quick-input-widget')
  // F1 is layout-independent; physical command-palette shortcuts can resolve
  // differently on keyboard layouts such as Hungarian QWERTZ.
  await page.keyboard.press('F1')
  await palette.waitFor({ state: 'visible' })
  const input = palette.locator('.monaco-inputbox .input')
  await input.fill('>Google Drive')
  const labels = await palette.locator('.monaco-highlighted-label').allInnerTexts()
  await page.keyboard.press('Escape')
  await palette.waitFor({ state: 'hidden' })
  return labels
}

const nativeFileMenuPaths = async (application: ElectronApplication): Promise<string[]> =>
  application.evaluate(({ Menu }) => {
    type NativeMenuItem = {
      label?: string
      submenu?: { items: NativeMenuItem[] } | null
    }
    const fileMenu = Menu.getApplicationMenu()?.items.find(
      (item) => item.label === 'File',
    )?.submenu
    const paths: string[] = []
    const collect = (
      items: readonly NativeMenuItem[],
      parents: readonly string[] = [],
    ): void => {
      for (const item of items) {
        if (!item.label) continue
        const path = [...parents, item.label]
        if (item.submenu) collect(item.submenu.items, path)
        else paths.push(path.join(' > '))
      }
    }
    if (fileMenu) collect(fileMenu.items)
    return paths
  })

test.describe('storage plugin lifecycle', () => {
  test.setTimeout(180_000)

  test('starts without Drive and supports a manually installed provider lifecycle', async ({
    electronRuntime,
    rockit,
  }) => {
    await rockit.shell.waitForReady()
    try {
      if (process.platform === 'win32') {
        // Windows uses Theia's custom menu, not Electron's application menu.
        const fileMenu = await rockit.shell.theia.menuBar.openMenu('File')
        try {
          const localFolder = await fileMenu.menuItemByNamePath('Add Data Source', 'Local Folder…')
          expect(localFolder).toBeDefined()
          expect(await localFolder?.isEnabled()).toBe(true)
        } finally {
          await fileMenu.close()
        }
      } else {
        await expect
          .poll(() => nativeFileMenuPaths(electronRuntime.application))
          .toEqual(expect.arrayContaining(['Add Data Source > Local Folder…']))
      }
    } catch (error) {
      const relevantDiagnostics = [
        ...electronRuntime.diagnostics.mainProcessConsole,
        ...electronRuntime.diagnostics.rendererErrors,
      ]
        .filter((entry) => /drive|plugin|remote.storage|error/i.test(entry))
        .slice(-40)
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\n${relevantDiagnostics.join('\n')}`,
      )
    }
    await expect
      .poll(() => googleDriveCommands(electronRuntime.page))
      .not.toContain('Google Drive: Refresh Now')

    const installedPlugin = path.join(electronRuntime.paths.plugins, pluginId)
    await copyDrivePlugin(installedPlugin)
    let restarted = await electronRuntime.restartWithPersistedState()
    await restarted.shell.waitForReady()
    await expect
      .poll(() => googleDriveCommands(electronRuntime.page))
      .toContain('Google Drive: Refresh Now')

    await rm(installedPlugin, { recursive: true })
    restarted = await electronRuntime.restartWithPersistedState()
    await restarted.shell.waitForReady()
    await expect
      .poll(() => googleDriveCommands(electronRuntime.page))
      .not.toContain('Google Drive: Refresh Now')

    await copyDrivePlugin(installedPlugin)
    restarted = await electronRuntime.restartWithPersistedState()
    await restarted.shell.waitForReady()
    await expect
      .poll(() => googleDriveCommands(electronRuntime.page))
      .toContain('Google Drive: Refresh Now')

    const manifestPath = path.join(installedPlugin, 'package.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      version: string
    }
    manifest.version = '1.0.1'
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

    restarted = await electronRuntime.restartWithPersistedState()
    await restarted.shell.waitForReady()
    await expect
      .poll(() => googleDriveCommands(electronRuntime.page))
      .toContain('Google Drive: Refresh Now')
  })
})
