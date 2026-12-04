// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { readFile, writeFile } from 'node:fs/promises'
import {
  unexpectedMainProcessErrors,
  unexpectedRendererErrors,
} from '../support/diagnostics'
import { expect, test } from '../support/electron-app'

const persistedName = 'Persisted Electron E2E Dataset'

const readRootName = async (metadataPath: string): Promise<unknown> => {
  const crate = JSON.parse(await readFile(metadataPath, 'utf8')) as {
    '@graph'?: Array<Record<string, unknown>>
  }
  return crate['@graph']?.find((entity) => entity['@id'] === './')?.name
}

test.describe('Electron metadata persistence', () => {
  test('saves crate changes from Entities, Structure, and Workspace', async ({
    appPage,
    rockit,
    testWorkspace,
  }) => {
    await rockit.shell.waitForReady()
    await rockit.fileExplorer.waitForVisible()
    await rockit.editor.waitForVisible()

    const entities = appPage.locator('.entities-overview-panel')
    if (!(await entities.isVisible())) {
      await rockit.shell.runCommand('View: Toggle Entities')
    }
    const entitySearch = entities.getByPlaceholder('Search entity name', { exact: true })
    const focusPanels = [
      { name: 'Entities', root: entities, focus: () => entitySearch.focus() },
      { name: 'Structure', root: rockit.structure.root, focus: () => rockit.structure.root.focus() },
      { name: 'Workspace', root: rockit.fileExplorer.root, focus: () => rockit.fileExplorer.selectFile('data.txt') },
    ]

    for (const panel of focusPanels) {
      await rockit.shell.activateTab('Metadata: ./')
      const name = `Saved from ${panel.name}`
      await rockit.editor.setEntityName(name)
      expect(await readRootName(testWorkspace.metadataPath)).not.toBe(name)
      await panel.focus()
      await expect(panel.root.and(appPage.locator(':focus-within'))).toBeVisible()
      await appPage.keyboard.press('ControlOrMeta+s')
      await expect.poll(() => readRootName(testWorkspace.metadataPath)).toBe(name)
    }
  })

  test('saves root metadata and reloads it with fresh application state', async ({
    electronDiagnostics,
    electronRuntime,
    rockit,
    testWorkspace,
  }) => {
    await rockit.shell.waitForReady()
    await rockit.fileExplorer.waitForVisible()
    await rockit.editor.waitForVisible()

    const firstApplication = electronRuntime.application
    const firstProcess = firstApplication.process()
    const firstRuntimePaths = { ...electronRuntime.paths }

    await rockit.editor.setEntityName(persistedName)
    await expect(rockit.editor.propertyInput('name')).toHaveValue(persistedName)
    await rockit.editor.save()
    await expect
      .poll(() => readRootName(testWorkspace.metadataPath), {
        message: 'edited root name to be saved to ro-crate-metadata.json',
      })
      .toBe(persistedName)

    const relaunched = await electronRuntime.restartWithFreshState()

    expect(electronRuntime.application).not.toBe(firstApplication)
    expect(firstProcess.exitCode !== null || firstProcess.signalCode !== null).toBe(true)
    expect(electronRuntime.paths.electronUserData).not.toBe(
      firstRuntimePaths.electronUserData,
    )
    expect(electronRuntime.paths.home).not.toBe(firstRuntimePaths.home)
    expect(electronRuntime.paths.rockitRoot).not.toBe(firstRuntimePaths.rockitRoot)

    await relaunched.shell.waitForReady()
    await relaunched.fileExplorer.waitForVisible()
    await relaunched.editor.waitForVisible()

    await expect(relaunched.editor.propertyInput('name')).toHaveValue(persistedName)
    expect(await readRootName(testWorkspace.metadataPath)).toBe(persistedName)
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

test.describe('Electron remote ID conversion', () => {
  test.use({ electronExternalChangeAction: 'auto' })

  const remoteId = 'https://w3id.org/arp/ro-id/hdl:21.15109/ARP/TEST/file/123'
  const readGraph = async (metadataPath: string) =>
    JSON.parse(await readFile(metadataPath, 'utf8'))['@graph'] as Record<string, unknown>[]

  test.beforeEach(async ({ testWorkspace }) => {
    const graph = await readGraph(testWorkspace.metadataPath)
    const [descriptor, root, file] = graph
    await writeFile(
      testWorkspace.metadataPath,
      JSON.stringify({
        '@context': 'https://w3id.org/ro/crate/1.1/context',
        '@graph': [
          descriptor,
          { ...root, '@arpPid': 'hdl:21.15109/ARP/TEST', hasPart: [{ '@id': remoteId }] },
          { ...file, '@id': remoteId, name: 'data.txt' },
        ],
      }, null, 2),
    )
  })

  test('saves converted IDs before the completion notification is dismissed', async ({
    appPage,
    rockit,
    testWorkspace,
  }) => {
    await rockit.shell.waitForReady()
    await appPage.getByRole('button', { name: 'Convert to workspace-relative IDs' }).click()
    const completed = appPage.locator('.theia-notification-toasts').getByText(
      'Converted 1 entities and updated references.',
      { exact: false },
    )
    await expect(completed).toBeVisible()
    await rockit.editor.waitForVisible()

    const metadataTab = rockit.shell.tab('Metadata: ./')
    await expect(metadataTab).toBeVisible()
    await expect(metadataTab).not.toHaveClass(/theia-mod-dirty/)
    await expect(rockit.editor.content.getByText('data.txt', { exact: true }).first()).toBeVisible()
    const [, root, file] = await readGraph(testWorkspace.metadataPath)
    expect(root.hasPart).toEqual([{ '@id': 'data.txt' }])
    expect(file['@id']).toBe('data.txt')
    await expect(completed).toBeVisible()
    await expect(appPage.getByText(/changed outside the application/)).toHaveCount(0)
    await expect(appPage.getByText('RO-Crate IDs converted to workspace-relative paths.')).toHaveCount(0)
  })
})
