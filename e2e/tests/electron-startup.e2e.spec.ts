// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import {
  unexpectedMainProcessErrors,
  unexpectedRendererErrors,
} from '../support/diagnostics'
import { expect, test } from '../support/electron-app'

test.describe('Electron startup', () => {
  test('resizes the workbench when the window grows during the loading animation', async ({
    appPage,
    electronApp,
    rockit,
  }) => {
    await rockit.shell.waitForReady()
    const browserWindowHandle = await electronApp.browserWindow(appPage)
    await browserWindowHandle.evaluate((browserWindow) => {
      browserWindow.unmaximize()
      browserWindow.setContentSize(800, 600)
    })
    await appPage.exposeFunction('resizeDuringStartup', async () => {
      await browserWindowHandle.evaluate((browserWindow) => browserWindow.setContentSize(1100, 800))
    })
    await appPage.addInitScript(() => {
      const observer = new MutationObserver(() => {
        const preload = document.querySelector<HTMLElement>('.theia-preload')
        if (!preload) return
        // Keep the resize inside the interval before Core installs its listener.
        preload.style.transitionDuration = '2s'
        if (preload.classList.contains('theia-hidden')) {
          observer.disconnect()
          void (window as unknown as { resizeDuringStartup(): Promise<void> }).resizeDuringStartup()
        }
      })
      observer.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] })
    })
    await appPage.reload()
    await expect.poll(() => appPage.evaluate(() => window.innerWidth)).toBe(1100)
    await expect.poll(() => appPage.evaluate(() => {
      const status = document.getElementById('theia-statusBar')?.getBoundingClientRect()
      return status ? Math.max(
        Math.abs(status.bottom - window.innerHeight),
        Math.abs(status.right - window.innerWidth),
      ) : Infinity
    })).toBeLessThanOrEqual(2)
    await rockit.shell.waitForReady()
    await expect(rockit.shell.mainContent).toBeVisible()
  })

  test('opens the fixture RO-Crate in the RocKIT shell', async ({
    appPage,
    electronApp,
    electronDiagnostics,
    rockit,
    testWorkspace,
  }) => {
    await rockit.shell.waitForReady()
    await rockit.fileExplorer.waitForVisible()
    await rockit.editor.waitForVisible()

    await expect(rockit.shell.root).toBeVisible()
    await expect(rockit.shell.mainContent).toBeVisible()
    await expect(rockit.shell.statusBar).toBeVisible()
    await expect(rockit.shell.tab('Metadata: ./')).toBeVisible()

    await expect(rockit.fileExplorer.fileNode('data.txt')).toBeVisible()
    await expect(rockit.fileExplorer.fileNode('ro-crate-metadata.json')).toBeVisible()

    await expect(rockit.editor.property('@id')).toContainText('./')
    await expect(rockit.editor.property('@type')).toContainText('Dataset')
    await expect(rockit.editor.propertyInput('name')).toHaveValue('RocKIT E2E Fixture')

    const workspaceUrlPath = testWorkspace.path
      .replaceAll('\\', '/')
      .replace(/^([A-Z]):/, (_match, drive: string) => `${drive.toLowerCase()}:`)
    expect(decodeURI(appPage.url())).toContain(workspaceUrlPath)
    expect(electronApp.process().exitCode).toBeNull()

    expect(
      unexpectedMainProcessErrors(electronDiagnostics),
      'unexpected Electron main-process errors',
    ).toEqual([])
    expect(
      unexpectedRendererErrors(electronDiagnostics),
      'unexpected Electron renderer errors',
    ).toEqual([])
  })
})
