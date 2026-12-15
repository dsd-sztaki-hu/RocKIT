// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { readFile, readdir } from 'node:fs/promises'
import * as path from 'node:path'
import { expect, test } from '../support/electron-app'

const metadataName = 'ro-crate-metadata.json'
const context = 'https://w3id.org/ro/crate/1.1/context'

const readCrate = async (metadataPath: string): Promise<Record<string, any>> =>
  JSON.parse(await readFile(metadataPath, 'utf8')) as Record<string, any>

const readBackup = async (workspacePath: string): Promise<Record<string, any>> => {
  const directory = path.join(workspacePath, '.rockit', 'backups')
  const files = (await readdir(directory)).filter((name) =>
    /^ro-crate-metadata-.*\.json$/.test(name),
  )
  expect(files).toHaveLength(1)
  return readCrate(path.join(directory, files[0]))
}

test.describe('Electron structural recovery: missing context', () => {
  test.use({ workspaceFixtureName: 'recovery-missing-context-ro-crate' })

  test('shows the error and applies a consented repair without changing graph entities', async ({
    rockit,
    testWorkspace,
  }) => {
    const originalText = await readFile(testWorkspace.metadataPath, 'utf8')
    const original = JSON.parse(originalText) as Record<string, any>
    await rockit.shell.waitForReady()

    const dialog = rockit.metadataRecovery.root
    await expect(dialog.locator('.dialogTitle')).toContainText('Repair RO-Crate metadata')
    await expect(dialog.getByText('Proposed @context:')).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Apply proposed repair' })).toBeEnabled()
    await expect(rockit.validation.root).toContainText("The crate file does not have a '@context'.")
    await expect(rockit.editor.root).toContainText('Repair RO-Crate structural errors before editing metadata.')
    expect(await readFile(testWorkspace.metadataPath, 'utf8')).toBe(originalText)

    await dialog.getByRole('button', { name: 'Apply proposed repair' }).click()
    await expect(dialog).toBeHidden()
    await expect.poll(() => readCrate(testWorkspace.metadataPath)).toMatchObject({
      '@context': context,
      '@graph': original['@graph'],
    })
    expect(await readBackup(testWorkspace.path)).toEqual(original)
    await rockit.shell.activateTab('Metadata: ./')
    await rockit.editor.waitForVisible()
    await expect(rockit.validation.root).not.toContainText("The crate file does not have a '@context'.")
  })
})

test.describe('Electron structural recovery: missing graph', () => {
  test.use({ workspaceFixtureName: 'recovery-missing-graph-ro-crate' })

  test('requires regeneration and keeps the original metadata in a backup', async ({
    rockit,
    testWorkspace,
  }) => {
    const originalText = await readFile(testWorkspace.metadataPath, 'utf8')
    const original = JSON.parse(originalText) as Record<string, any>
    await rockit.shell.waitForReady()

    const dialog = rockit.metadataRecovery.root
    await expect(dialog.locator('.dialogTitle')).toContainText('Repair RO-Crate metadata')
    await expect(dialog.getByRole('button', { name: 'Apply proposed repair' })).toHaveCount(0)
    await expect(rockit.validation.root).toContainText("The crate file does not have '@graph'")
    await expect(rockit.editor.root).toContainText('Repair RO-Crate structural errors before editing metadata.')
    expect(await readFile(testWorkspace.metadataPath, 'utf8')).toBe(originalText)

    await dialog.getByRole('button', { name: 'Regenerate from workspace' }).click()
    await expect(dialog.locator('.dialogTitle')).toContainText('Incomplete RO-Crate metadata')
    await expect(dialog.getByRole('button', { name: 'Generate valid JSON file' })).toBeVisible()
    await rockit.metadataRecovery.generate('invalid')

    await expect.poll(() => readCrate(testWorkspace.metadataPath)).toMatchObject({
      '@context': expect.arrayContaining(['https://w3id.org/ro/crate/1.3/context']),
      '@graph': expect.arrayContaining([
        expect.objectContaining({ '@id': metadataName }),
        expect.objectContaining({ '@id': './' }),
        expect.objectContaining({ '@id': 'payload.txt' }),
      ]),
    })
    expect(await readBackup(testWorkspace.path)).toEqual(original)
    await rockit.shell.activateTab('Metadata: ./')
    await rockit.editor.waitForVisible()
    await expect(rockit.validation.root).not.toContainText("The crate file does not have '@graph'")
  })
})
