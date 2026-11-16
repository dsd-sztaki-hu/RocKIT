// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import type { ElectronApplication, Page } from '@playwright/test'
import { expect, test } from '../support/electron-app'

const repositoryRoot = path.resolve(__dirname, '..', '..')
const pluginId = 'SZTAKI-DSD.google-drive-storage-provider'
const pluginSource = path.join(repositoryRoot, 'plugins', pluginId)
const pluginVsix = path.join(
  repositoryRoot,
  'dist',
  'storage-plugins',
  `${pluginId}-1.0.0.vsix`,
)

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

  test.describe('without the Drive provider', () => {
    test.use({ electronExcludedPluginIds: [pluginId] })

    test('starts normally and omits Drive commands', async ({
      electronRuntime,
      rockit,
    }) => {
      await rockit.shell.waitForReady()
      await expect(googleDriveCommands(electronRuntime.page)).resolves.not.toContain(
        'Google Drive: Refresh Now',
      )
    })
  })

  test('supports bundled, absent, manually installed, re-enabled, and updated Drive providers', async ({
    electronRuntime,
    rockit,
  }) => {
    await rockit.shell.waitForReady()
    try {
      await expect
        .poll(() => nativeFileMenuPaths(electronRuntime.application))
        .toEqual(
          expect.arrayContaining([
            'Open from Remote > Google Drive…',
            'Add Data Source > Local Folder…',
            'Add Data Source > Google Drive…',
          ]),
        )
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
      .toContain('Google Drive: Refresh Now')

    const installedPlugin = path.join(electronRuntime.paths.plugins, pluginId)
    await rm(installedPlugin, { recursive: true })
    let restarted = await electronRuntime.restartWithPersistedState()
    await restarted.shell.waitForReady()
    await expect
      .poll(() => googleDriveCommands(electronRuntime.page))
      .not.toContain('Google Drive: Refresh Now')

    const userExtensionDirectory = path.join(
      electronRuntime.paths.rockitRoot,
      'extensions',
    )
    const installedVsix = path.join(userExtensionDirectory, path.basename(pluginVsix))
    const deployedPlugin = path.join(
      electronRuntime.paths.rockitRoot,
      'deployedPlugins',
      'sztaki-dsd.google-drive-storage-provider@1.0.0',
    )
    await mkdir(userExtensionDirectory, { recursive: true })
    await cp(pluginVsix, installedVsix)
    restarted = await electronRuntime.restartWithPersistedState()
    await restarted.shell.waitForReady()
    await expect
      .poll(() => googleDriveCommands(electronRuntime.page))
      .toContain('Google Drive: Refresh Now')

    await rm(installedVsix)
    await rm(deployedPlugin, { recursive: true })
    restarted = await electronRuntime.restartWithPersistedState()
    await restarted.shell.waitForReady()
    await expect
      .poll(() => googleDriveCommands(electronRuntime.page))
      .not.toContain('Google Drive: Refresh Now')

    await cp(pluginVsix, installedVsix)
    restarted = await electronRuntime.restartWithPersistedState()
    await restarted.shell.waitForReady()
    await expect
      .poll(() => googleDriveCommands(electronRuntime.page))
      .toContain('Google Drive: Refresh Now')

    await rm(installedVsix)
    await rm(deployedPlugin, { recursive: true })
    await cp(pluginSource, installedPlugin, { recursive: true })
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
