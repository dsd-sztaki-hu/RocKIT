// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import {
  unexpectedMainProcessErrors,
  unexpectedRendererErrors,
} from '../support/diagnostics'
import { expect, test } from '../support/electron-app'

type JsonObject = Record<string, unknown>

const profileName = 'E2E Global Author'
const authorName = 'E2E Global Library Author'
const authorAffiliation = 'RocKIT Test Laboratory'

const readJson = async (filePath: string): Promise<JsonObject> =>
  JSON.parse(await readFile(filePath, 'utf8')) as JsonObject

const readJsonIfReady = async (filePath: string): Promise<JsonObject | undefined> => {
  try {
    return await readJson(filePath)
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined
    }
    throw error
  }
}

const readGraph = async (metadataPath: string): Promise<JsonObject[]> => {
  try {
    const crate = await readJson(metadataPath)
    return Array.isArray(crate['@graph']) ? (crate['@graph'] as JsonObject[]) : []
  } catch (error) {
    if (error instanceof SyntaxError) {
      return []
    }
    throw error
  }
}

const referenceId = (value: unknown): string | undefined => {
  const first = Array.isArray(value) ? value[0] : value
  if (!first || typeof first !== 'object') {
    return undefined
  }
  const id = (first as JsonObject)['@id']
  return typeof id === 'string' ? id : undefined
}

const entityTypes = (entity: JsonObject | undefined): string[] => {
  const types = entity?.['@type']
  return (Array.isArray(types) ? types : [types]).filter(
    (type): type is string => typeof type === 'string',
  )
}

test.use({ rockitRuntimeFixtureName: 'global-author-profile' })

test.describe('Workspace consent for automatic global entity import', () => {
  test.use({ globalEntityImport: 'ask', electronExternalChangeAction: 'auto' })

  const title = 'Add reusable entities to the Global Entity Library?'
  const toggle = 'Toggle Global Entity Sync'
  const contactName = 'Private Test Contact'
  const crateAuthor = 'Private Test Author'

  test.beforeEach(async ({ testWorkspace }) => {
    const crate = await readJson(testWorkspace.metadataPath)
    const graph = crate['@graph'] as JsonObject[]
    graph.push(
      { '@id': '#author', '@type': 'author', name: crateAuthor },
      {
        '@id': '#contact',
        '@type': 'datasetContact',
        name: contactName,
        email: 'contact@example.test',
      },
    )
    await writeFile(testWorkspace.metadataPath, JSON.stringify(crate))
  })

  test('remembers a refusal, imports after enabling, and stops importing after disabling', async ({
    appPage,
    electronRuntime,
    rockit,
    testWorkspace,
  }) => {
    test.slow()
    const settingsPath = path.join(testWorkspace.path, '.rockit', 'global-entity-settings.json')
    const libraryPath = path.join(electronRuntime.paths.rockitRoot, 'global-entities.json')
    const setting = async () => (await readJsonIfReady(settingsPath))?.autoImportGlobalEntities
    const titleLocator = appPage.getByText(title, { exact: true })
    await rockit.shell.waitForReady()
    await expect(titleLocator).toBeVisible()
    await expect(readFile(libraryPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await appPage.getByRole('button', { name: 'No', exact: true }).click()
    await expect.poll(setting).toBe(false)
    await rockit.globalEntities.open()
    await expect(rockit.globalEntities.row(crateAuthor)).toHaveCount(0)
    await expect(readFile(libraryPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })

    const reopened = await electronRuntime.restartWithPersistedState()
    await reopened.shell.waitForReady()
    await reopened.globalEntities.open()
    await expect(reopened.shell.page.getByText(title, { exact: true })).toHaveCount(0)
    const menuBar = reopened.shell.menuBar
    const openRoCrateMenu = () => menuBar.getByText('RO-Crate', { exact: true }).click()
    const hasCustomMenu = await menuBar.isVisible()
    if (hasCustomMenu) {
      await openRoCrateMenu()
      await reopened.shell.page.getByRole('menuitem', { name: toggle, exact: true }).click()
    } else {
      await reopened.shell.runCommand(toggle)
    }
    await expect.poll(setting).toBe(true)
    await expect.poll(() => readJsonIfReady(libraryPath)).toMatchObject({
      author: [{ entity: { name: crateAuthor } }],
      datasetContact: [{ entity: { name: contactName, email: 'contact@example.test' } }],
    })

    if (hasCustomMenu) {
      await openRoCrateMenu()
      const checkedToggle = reopened.shell.page.getByRole('menuitemcheckbox', { name: toggle })
      await expect(checkedToggle).toHaveAttribute('aria-checked', 'true')
      await checkedToggle.click()
    } else {
      await reopened.shell.runCommand(toggle)
    }
    await expect.poll(setting).toBe(false)
    const crate = await readJson(testWorkspace.metadataPath)
    ;(crate['@graph'] as JsonObject[]).push({
      '@id': '#new-author',
      '@type': 'author',
      name: 'Author Added After Opt-out',
    })
    const libraryBefore = await readFile(libraryPath, 'utf8')
    await writeFile(testWorkspace.metadataPath, JSON.stringify(crate))
    const reopenedAgain = await electronRuntime.restartWithPersistedState()
    await reopenedAgain.shell.waitForReady()
    await reopenedAgain.globalEntities.open()
    await expect(reopenedAgain.globalEntities.row('Author Added After Opt-out')).toHaveCount(0)
    expect(await readFile(libraryPath, 'utf8')).toBe(libraryBefore)
  })

  test.describe('workspace with a preconfigured opt-in', () => {
    test.beforeEach(async ({ testWorkspace }) => {
      const settingsDir = path.join(testWorkspace.path, '.rockit')
      await mkdir(settingsDir, { recursive: true })
      await writeFile(
        path.join(settingsDir, 'global-entity-settings.json'),
        JSON.stringify({ autoImportGlobalEntities: true }),
      )
    })

    test('requires local approval and then imports future crate contacts', async ({
      appPage,
      electronRuntime,
      rockit,
      testWorkspace,
    }) => {
      const libraryPath = path.join(electronRuntime.paths.rockitRoot, 'global-entities.json')
      await rockit.shell.waitForReady()
      await expect(appPage.getByText(title, { exact: true })).toBeVisible()
      await expect(readFile(libraryPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
      await appPage.getByRole('button', { name: 'Yes, enable', exact: true }).click()
      await expect.poll(() => readJsonIfReady(libraryPath)).toMatchObject({
        author: [{ entity: { name: crateAuthor } }],
      })
      const entities = appPage.locator('.entities-overview-panel')
      if (!(await entities.isVisible())) {
        await rockit.shell.runCommand('View: Toggle Entities')
      }
      const authorRow = entities.getByText(crateAuthor, { exact: true })
      if (!(await authorRow.isVisible())) {
        await entities.getByText('Author', { exact: true }).click()
      }
      await authorRow.dblclick()
      await rockit.editor.waitForVisible()
      await rockit.editor.setTextProperty('name', 'Unsaved Author Rename')
      await expect(rockit.editor.propertyInput('name')).toHaveValue('Unsaved Author Rename')
      await rockit.globalEntities.open()
      await expect(rockit.globalEntities.row(crateAuthor)).toBeVisible()
      expect(await readFile(libraryPath, 'utf8')).not.toContain('Unsaved Author Rename')
      await rockit.shell.activateTab('Metadata: Unsaved Author Rename')
      await rockit.editor.undo()
      await expect(rockit.editor.propertyInput('name')).toHaveValue(crateAuthor)

      const crate = await readJson(testWorkspace.metadataPath)
      ;(crate['@graph'] as JsonObject[]).push({
        '@id': '#later-author',
        '@type': 'author',
        name: 'Author Added After Opt-in',
      })
      await writeFile(testWorkspace.metadataPath, JSON.stringify(crate))
      await expect.poll(() => readJsonIfReady(libraryPath)).toMatchObject({
        author: expect.arrayContaining([
          expect.objectContaining({ entity: expect.objectContaining({ name: 'Author Added After Opt-in' }) }),
        ]),
      })
    })
  })
})

test.describe('Electron Global Entity Library', () => {
  test('shows a persistent error for invalid library JSON and reloads after repair', async ({
    electronRuntime,
    rockit,
  }) => {
    await rockit.shell.waitForReady()
    const libraryPath = path.join(electronRuntime.paths.rockitRoot, 'global-entities.json')
    const brokenJson = '{"author":'
    await writeFile(libraryPath, brokenJson)
    const reopened = await electronRuntime.restartWithPersistedState()
    await reopened.shell.waitForReady()
    await reopened.shell.runCommand('Open Global Entity Library')
    const error = reopened.globalEntities.root.getByRole('alert')
    await expect(error).toContainText('Global Entity Library is unavailable.')
    await expect(error).toContainText('global-entities.json contains invalid JSON.')
    await expect(reopened.globalEntities.table).toHaveCount(0)
    expect(await readFile(libraryPath, 'utf8')).toBe(brokenJson)

    await writeFile(libraryPath, '{}')
    await reopened.shell.activateTab('Metadata: ./')
    await reopened.globalEntities.open()
    await expect(error).toHaveCount(0)
    expect(await readFile(libraryPath, 'utf8')).toBe('{}')
  })

  test('creates a global author, selects it in the crate, and persists its mapping', async ({
    electronDiagnostics,
    electronRuntime,
    rockit,
    testWorkspace,
  }) => {
    test.slow()

    await rockit.shell.waitForReady()
    await rockit.editor.waitForVisible()
    await rockit.profiles.associate(profileName)
    await rockit.profiles.selectProfileTab(profileName)
    await expect(rockit.editor.property('author')).toBeVisible()

    await rockit.globalEntities.open()
    await rockit.globalEntities.addAuthor(authorName, authorAffiliation)
    await expect(rockit.globalEntities.row(authorName)).toContainText(authorAffiliation)

    const libraryPath = path.join(
      electronRuntime.paths.rockitRoot,
      'global-entities.json',
    )
    const library = await readJson(libraryPath)
    const authorRecords = library.author as JsonObject[]
    expect(authorRecords).toHaveLength(1)
    const recordId = String(authorRecords[0].recordId)
    expect(authorRecords[0].entity).toMatchObject({
      '@type': ['author'],
      authorAffiliation,
      authorName,
      name: authorName,
    })

    await rockit.shell.activateTab('Metadata: ./')
    await rockit.profiles.selectProfileTab(profileName)
    await rockit.editor.selectGlobalEntity('author', 'Author', authorName)
    await expect(
      rockit.editor.property('author').getByText(authorName, { exact: true }),
    ).toBeVisible()

    const mappingPath = path.join(
      testWorkspace.path,
      '.rockit',
      'global-entity-mapping.json',
    )
    await expect(readFile(mappingPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await rockit.editor.save()
    let selectedAuthorId = ''
    await expect
      .poll(async () => {
        const graph = await readGraph(testWorkspace.metadataPath)
        const root = graph.find((entity) => entity['@id'] === './')
        selectedAuthorId = referenceId(root?.author) ?? ''
        const author = graph.find((entity) => entity['@id'] === selectedAuthorId)
        return {
          authorAffiliation: author?.authorAffiliation,
          authorName: author?.authorName,
          name: author?.name,
          rootAuthorId: selectedAuthorId,
          types: entityTypes(author),
        }
      })
      .toEqual({
        authorAffiliation,
        authorName,
        name: authorName,
        rootAuthorId: expect.stringMatching(/^#global-/),
        types: expect.arrayContaining(['author']),
      })

    await expect
      .poll(async () => {
        const mapping = await readJsonIfReady(mappingPath)
        return (mapping?.author as JsonObject | undefined)?.[recordId]
      })
      .toEqual({
        entityIds: [selectedAuthorId],
        lastSyncedHash: expect.stringMatching(/^[a-f0-9]{16}$/),
      })

    const relaunched = await electronRuntime.restartWithPersistedState()
    await relaunched.shell.waitForReady()
    await relaunched.editor.waitForVisible()
    await relaunched.profiles.selectProfileTab(profileName)
    await expect(
      relaunched.editor.property('author').getByText(authorName, { exact: true }),
    ).toBeVisible()
    await relaunched.globalEntities.open()
    await expect(relaunched.globalEntities.row(authorName)).toContainText(
      authorAffiliation,
    )

    const persistedLibrary = await readJson(libraryPath)
    expect((persistedLibrary.author as JsonObject[])[0]).toMatchObject({
      recordId,
      entity: { authorName, name: authorName },
    })
    const persistedMapping = await readJson(mappingPath)
    expect((persistedMapping.author as JsonObject)[recordId]).toMatchObject({
      entityIds: [selectedAuthorId],
    })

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
