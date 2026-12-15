// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { mkdir, readFile, realpath, stat, utimes, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

import JSZip = require('jszip')

import {
  unexpectedMainProcessErrors,
  unexpectedRendererErrors,
} from '../support/diagnostics'
import { expect, test } from '../support/electron-app'

const packageFileName = 'e2e-normal-package.zip'

test.use({ electronSaveDialogFileName: packageFileName })

test.describe('Electron packages with external files', () => {
  const winterMtime = new Date('2024-01-15T10:20:31Z')
  const summerMtime = new Date('2024-07-15T10:20:33Z')
  const externalId = (workspacePath: string, directory: string) =>
    pathToFileURL(path.join(workspacePath, '..', directory, 'data.txt')).href

  test.beforeEach(async ({ testWorkspace }) => {
    const crate = JSON.parse(await readFile(testWorkspace.metadataPath, 'utf8'))
    const root = crate['@graph'].find((entity: { '@id': string }) => entity['@id'] === './')
    for (const directory of ['external-a', 'external-b']) {
      const externalDirectory = path.join(testWorkspace.path, '..', directory)
      await mkdir(externalDirectory)
      const filePath = path.join(externalDirectory, 'data.txt')
      await writeFile(filePath, directory)
      await utimes(filePath, summerMtime, summerMtime)
      const id = externalId(testWorkspace.path, directory)
      crate['@graph'].push({
        '@id': id,
        '@type': 'File',
        name: 'data.txt',
        contentUrl: id,
      })
      root.hasPart.push({ '@id': id })
    }
    await mkdir(path.join(testWorkspace.path, 'imported_resources'))
    await writeFile(testWorkspace.metadataPath, JSON.stringify(crate))
    const preview = path.join(testWorkspace.path, 'ro-crate-preview.html')
    await writeFile(preview, '<p>Test preview</p>')
    await utimes(preview, winterMtime, winterMtime)
    await utimes(testWorkspace.metadataPath, summerMtime, summerMtime)
    await utimes(path.join(testWorkspace.path, 'data.txt'), winterMtime, winterMtime)
  })

  for (const mode of ['Normal Package', 'Clean RO-Crate Package'] as const) {
    test(`preserves timestamps and uses archive-relative IDs in ${mode}`, async ({
      appPage,
      electronRuntime,
      rockit,
      testWorkspace,
    }) => {
      const original = await readFile(testWorkspace.metadataPath, 'utf8')
      await rockit.shell.waitForReady()
      // Keep the external IDs intact so packaging can localize them in the ZIP.
      const conversionDialog = appPage.locator('#theia-dialog-shell').filter({
        has: appPage.locator('.dialogTitle').getByText('Convert RO-Crate metadata', { exact: true }),
      })
      await conversionDialog.getByRole('button', { name: 'Keep existing metadata', exact: true }).click()
      await expect(conversionDialog).toBeHidden()
      await rockit.editor.waitForVisible()
      const cdp = await appPage.context().newCDPSession(appPage)
      await cdp.send('Emulation.setTimezoneOverride', { timezoneId: 'Europe/Budapest' })
      await rockit.packageRoCrate.createPackage(mode, true)

      const outputPath = path.join(electronRuntime.paths.home, packageFileName)
      await expect.poll(() => stat(outputPath).then((entry) => entry.isFile()).catch(() => false))
        .toBe(true)
      const archive = await JSZip.loadAsync(await readFile(outputPath))
      // JSZip reads DOS wall times into UTC Date components. DOS stores seconds in pairs.
      expect(archive.file('data.txt')?.date.toISOString()).toBe('2024-01-15T11:20:30.000Z')
      expect(archive.file('ro-crate-preview.html')?.date.toISOString()).toBe('2024-01-15T11:20:30.000Z')
      expect(archive.file('ro-crate-metadata.json')?.date.toISOString()).toBe('2024-07-15T12:20:32.000Z')
      const exported = await archive.file('ro-crate-metadata.json')?.async('string')
      const { '@graph': graph } = JSON.parse(exported!)
      const paths = ['imported_resources_1/data.txt', 'imported_resources_1/data_1.txt']
      expect(graph.find((entity: { '@id': string }) => entity['@id'] === './').hasPart)
        .toEqual(['data.txt', ...paths].map((id) => ({ '@id': id })))
      for (const [index, id] of paths.entries()) {
        expect(graph).toContainEqual(expect.objectContaining({ '@id': id, contentUrl: id }))
        expect(await archive.file(id)?.async('string')).toBe(index === 0 ? 'external-a' : 'external-b')
        expect(archive.file(id)?.date.toISOString()).toBe('2024-07-15T12:20:32.000Z')
      }
      expect(exported).not.toContain('file://')
      expect(await readFile(testWorkspace.metadataPath, 'utf8')).toBe(original)
    })
  }
})

test.describe('Electron package and native command boundaries', () => {
  test('creates a normal ZIP through the native save-dialog boundary', async ({
    electronDiagnostics,
    electronRuntime,
    rockit,
    testWorkspace,
  }) => {
    await rockit.shell.waitForReady()
    await rockit.editor.waitForVisible()

    const outputPath = path.join(electronRuntime.paths.home, packageFileName)
    await rockit.packageRoCrate.createNormalPackage()

    await expect
      .poll(
        async () =>
          stat(outputPath)
            .then((entry) => entry.isFile())
            .catch(() => false),
        {
          message: 'the normal RO-Crate package to be written to the mocked save path',
        },
      )
      .toBe(true)

    const archive = await JSZip.loadAsync(await readFile(outputPath))
    const archiveFiles = Object.values(archive.files)
      .filter((entry) => !entry.dir)
      .map((entry) => entry.name)
    expect(archiveFiles).toEqual(
      expect.arrayContaining(['data.txt', 'ro-crate-metadata.json']),
    )
    expect(archiveFiles.some((entry) => entry.startsWith('.rockit/'))).toBe(false)
    expect(await archive.file('data.txt')?.async('string')).toBe(
      await readFile(path.join(testWorkspace.path, 'data.txt'), 'utf8'),
    )
    expect(await archive.file('ro-crate-metadata.json')?.async('string')).toBe(
      await readFile(testWorkspace.metadataPath, 'utf8'),
    )

    const interactions = await electronRuntime.readMainProcessInteractions()
    expect(interactions.saveDialogs).toEqual([
      expect.objectContaining({
        defaultPath: expect.stringMatching(/workspace\.zip$/),
        title: 'Save Normal Package',
      }),
    ])
    expect(interactions.openExternal).toEqual([])
    expect(interactions.showItemInFolder).toEqual([])

    expect(
      unexpectedMainProcessErrors(electronDiagnostics),
      'unexpected Electron main-process errors',
    ).toEqual([])
    expect(
      unexpectedRendererErrors(electronDiagnostics),
      'unexpected Electron renderer errors',
    ).toEqual([])
  })

  test('routes Electron-only file commands through mocked OS shell calls', async ({
    electronDiagnostics,
    electronRuntime,
    rockit,
    testWorkspace,
  }) => {
    await rockit.shell.waitForReady()
    await rockit.fileExplorer.waitForVisible()
    await rockit.fileExplorer.selectFile('data.txt')

    await rockit.shell.page.keyboard.press(
      process.platform === 'darwin' ? 'Meta+Alt+P' : 'Control+Alt+P',
    )
    await expect
      .poll(
        async () =>
          (await electronRuntime.readMainProcessInteractions()).showItemInFolder,
      )
      .toHaveLength(1)

    await rockit.fileExplorer.selectFile('data.txt')
    await rockit.shell.runCommand('Open With System Editor')
    await expect
      .poll(
        async () => (await electronRuntime.readMainProcessInteractions()).openExternal,
      )
      .toHaveLength(1)

    const expectedPayloadPath = await realpath(path.join(testWorkspace.path, 'data.txt'))
    const interactions = await electronRuntime.readMainProcessInteractions()
    expect(await Promise.all(interactions.showItemInFolder.map((value) => realpath(value))))
      .toEqual([expectedPayloadPath])
    expect(await Promise.all(interactions.openExternal.map((value) => realpath(value))))
      .toEqual([expectedPayloadPath])
    expect(interactions.saveDialogs).toEqual([])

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
