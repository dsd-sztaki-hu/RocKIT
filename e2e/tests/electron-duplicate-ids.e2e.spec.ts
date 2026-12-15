// Copyright (C) 2026 SZTAKI. SPDX-License-Identifier: Apache-2.0
import { readFile, writeFile } from 'node:fs/promises'
import { expect, test } from '../support/electron-app'

test.use({ workspaceFixtureName: 'duplicate-ids-ro-crate' })

const dialogFor = (page: import('@playwright/test').Page) =>
  page.locator('#theia-dialog-shell').filter({
    has: page
      .locator('.dialogTitle')
      .getByText('Duplicate entity IDs found', { exact: true }),
  })

test('keeps the conflict table open until external repairs resolve all duplicate IDs', async ({
  appPage,
  rockit,
  testWorkspace,
}) => {
  const original = await readFile(testWorkspace.metadataPath, 'utf8')
  await rockit.shell.waitForReady()
  const dialog = dialogFor(appPage)
  const checkAgain = dialog.getByRole('button', { name: 'Check again', exact: true })
  await expect(dialog).toBeVisible()
  for (const name of ['Entity A', 'Entity B', 'Entity C']) {
    await expect(dialog.getByRole('cell', { name, exact: true })).toBeVisible()
  }
  await expect(
    dialog.getByRole('button', { name: 'Open metadata JSON', exact: true }),
  ).toHaveCount(0)
  await expect(appPage.locator('#rockit-duplicate-ids-banner')).toHaveCount(0)
  expect(await readFile(testWorkspace.metadataPath, 'utf8')).toBe(original)

  await checkAgain.click()
  await expect(dialog.getByRole('cell', { name: 'Entity B', exact: true })).toBeVisible()
  await expect(checkAgain).toBeEnabled()

  const corrected = JSON.parse(original)
  corrected['@graph'][3]['@id'] = '#organization'
  await writeFile(testWorkspace.metadataPath, JSON.stringify(corrected, null, 2))
  await checkAgain.click()
  await expect(dialog.getByRole('cell', { name: 'Entity B', exact: true })).toHaveCount(0)
  await expect(dialog.getByRole('cell', { name: 'Entity C', exact: true })).toBeVisible()

  await writeFile(testWorkspace.metadataPath, '{')
  await checkAgain.click()
  await expect(
    dialog.getByText(
      'The metadata JSON could not be read or parsed. Correct the file and save it before checking again.',
      { exact: true },
    ),
  ).toBeVisible()
  expect(await readFile(testWorkspace.metadataPath, 'utf8')).toBe('{')

  corrected['@graph'][4]['@id'] = '#third-person'
  const correctedText = JSON.stringify(corrected, null, 2)
  await writeFile(testWorkspace.metadataPath, correctedText)
  await checkAgain.click()
  await expect(dialog).toHaveCount(0)
  await rockit.editor.waitForVisible()
  expect(await readFile(testWorkspace.metadataPath, 'utf8')).toBe(correctedText)
})

test('lets the user close a crate containing duplicate IDs without modifying metadata', async ({
  appPage,
  rockit,
  testWorkspace,
}) => {
  const original = await readFile(testWorkspace.metadataPath, 'utf8')
  await rockit.shell.waitForReady()
  const dialog = dialogFor(appPage)
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'Close RO-Crate', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(await readFile(testWorkspace.metadataPath, 'utf8')).toBe(original)
})
