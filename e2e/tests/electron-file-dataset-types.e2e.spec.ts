// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { readFile, stat } from 'node:fs/promises'
import * as path from 'node:path'
import {
  unexpectedMainProcessErrors,
  unexpectedRendererErrors,
} from '../support/diagnostics'
import { expect, test } from '../support/electron-app'

test.use({ workspaceFixtureName: 'file-dataset-conflict' })

const readGraph = async (metadataPath: string): Promise<Array<Record<string, any>>> => {
  const crate = JSON.parse(await readFile(metadataPath, 'utf8'))
  return crate['@graph']
}

test('warns about imported File/Dataset types and preserves the file ID across save and reload', async ({
  electronDiagnostics,
  electronRuntime,
  rockit,
  testWorkspace,
}) => {
  await rockit.shell.waitForReady()
  await rockit.editor.waitForVisible()

  await expect(rockit.editor.page.getByText(
    "Entity 'data.txt' has both File and Dataset types. Choose the type that matches the resource.",
  ).first()).toBeVisible()

  await rockit.structure.openEntity('Fixture data')
  await rockit.editor.setEntityName('Edited fixture data')
  await rockit.editor.save()

  const assertSavedFile = async () => {
    const graph = await readGraph(testWorkspace.metadataPath)
    const file = graph.find((entity) => entity['@id'] === 'data.txt')
    const root = graph.find((entity) => entity['@id'] === './')
    expect(file).toMatchObject({
      '@type': ['File', 'Dataset'],
      name: 'Edited fixture data',
    })
    const parts = Array.isArray(root?.hasPart) ? root.hasPart : [root?.hasPart]
    expect(parts).toEqual([{ '@id': 'data.txt' }])
    expect((await stat(path.join(testWorkspace.path, 'data.txt'))).isFile()).toBe(true)
    expect(graph.some((entity) => entity['@id'] === 'data.txt/')).toBe(false)
  }

  await expect.poll(async () =>
    (await readGraph(testWorkspace.metadataPath)).some((entity) =>
      entity['@id'] === 'data.txt' && entity.name === 'Edited fixture data',
    ),
  ).toBe(true)
  await assertSavedFile()

  const relaunched = await electronRuntime.restartWithFreshState()
  await relaunched.shell.waitForReady()
  await relaunched.editor.waitForVisible()
  await relaunched.structure.openEntity('Edited fixture data')
  await expect(relaunched.editor.propertyInput('name')).toHaveValue('Edited fixture data')
  await assertSavedFile()

  expect(unexpectedMainProcessErrors(electronDiagnostics)).toEqual([])
  expect(unexpectedRendererErrors(electronDiagnostics)).toEqual([])
})
