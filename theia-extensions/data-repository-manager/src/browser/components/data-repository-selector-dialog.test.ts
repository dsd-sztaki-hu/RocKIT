// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import 'reflect-metadata'
import { act } from 'react'

import { DataRepositorySelectorDialog } from './data-repository-selector-dialog'
import type { DataRepositoryConfig } from '../types'

;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

const repository = (providerId?: string): DataRepositoryConfig => ({
  id: 'repository-1',
  title: 'Legacy repository',
  baseUrl: 'https://repository.example.org',
  providerId,
})

const renderDialog = (repositories: DataRepositoryConfig[]) => {
  const dialog = new DataRepositorySelectorDialog(
    repositories,
    {
      onDidChange: jest.fn(() => ({ dispose: jest.fn() })),
    } as any,
    {
      getProviderForRepository: jest.fn(),
      supports: jest.fn(() => false),
    } as any,
  ) as any

  act(() => dialog.render())
  return dialog
}

describe('DataRepositorySelectorDialog', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('selects a repository for linking without offering unrelated operations', async () => {
    const repo = repository('arp')
    const dialog = new DataRepositorySelectorDialog(
      [repo],
      { onDidChange: jest.fn(() => ({ dispose: jest.fn() })) } as any,
      { getProviderForRepository: jest.fn(), supports: jest.fn(() => true) } as any,
      true, {}, undefined, undefined, undefined, 'link',
    ) as any
    const accept = jest.spyOn(dialog, 'accept').mockResolvedValue(undefined)
    const edit = jest.spyOn(dialog, 'handleEditRepository').mockResolvedValue(undefined)
    act(() => dialog.render())
    const select = dialog.contentNode.querySelector('[aria-label="Link via Legacy repository"]')
    expect(select).not.toBeNull()
    expect(dialog.isValid(undefined)).toBe(false)
    expect(dialog.node.querySelector('.data-repo-selector__link-button')).toBeNull()
    expect(dialog.contentNode.querySelector('[aria-label="Export to Legacy repository"]')).toBeNull()
    expect(dialog.contentNode.querySelector('[aria-label="Import from Legacy repository"]')).toBeNull()
    await act(async () => dialog.contentNode.querySelector('[aria-label="Edit repository Legacy repository"]').click())
    expect(edit).toHaveBeenCalledWith(repo)
    expect(accept).not.toHaveBeenCalled()
    await act(async () => select.click())
    expect(dialog.value).toEqual({ repository: repo, action: 'link' })
    expect(dialog.isValid(dialog.value)).toBe(true)
    expect(accept).toHaveBeenCalled()
    act(() => dialog.reactRoot.unmount())
  })

  it('explains when linking is unavailable and disables selection', () => {
    const repo = repository('arp')
    const dialog = new DataRepositorySelectorDialog(
      [repo],
      { onDidChange: jest.fn(() => ({ dispose: jest.fn() })) } as any,
      { getProviderForRepository: jest.fn(), supports: jest.fn(() => false) } as any,
      true, {}, undefined, undefined, undefined, 'link',
    ) as any
    act(() => dialog.render())
    expect(dialog.contentNode.querySelector('[role="alert"]')?.textContent)
      .toContain('No configured repository supports linking.')
    expect(dialog.contentNode.querySelector('[aria-label="Link via Legacy repository"]').disabled).toBe(true)
    act(() => dialog.reactRoot.unmount())
  })

  it('keeps the account list filtered when repository settings are reloaded', async () => {
    const matching = repository('arp')
    const unrelated = { ...matching, id: 'unrelated', baseUrl: 'https://other.example' }
    const dialog = new DataRepositorySelectorDialog(
      [matching],
      {
        onDidChange: jest.fn(() => ({ dispose: jest.fn() })),
        loadRepositories: jest.fn().mockResolvedValue([matching, unrelated]),
      } as any,
      { getProviderForRepository: jest.fn(), supports: jest.fn(() => true) } as any,
      true, {}, undefined, undefined, undefined, 'link',
      repo => repo.baseUrl === matching.baseUrl,
    ) as any
    await act(async () => dialog.loadRepositories())
    expect(dialog.repositories).toEqual([matching])
    act(() => dialog.reactRoot.unmount())
  })

  it('opens export editing from its pen button without selecting an operation', async () => {
    const repo = repository('arp')
    const target = {
      pid: 'doi:example', target: 'https://repository.example.org/dataset/1',
      repository: repo.baseUrl, mappingFile: 'mapping.json', datasetName: 'Example export',
      syncType: 'create' as const,
    }
    const onEdit = jest.fn(async () => true)
    const dialog = new DataRepositorySelectorDialog(
      [repo],
      { onDidChange: jest.fn(() => ({ dispose: jest.fn() })) } as any,
      { getProviderForRepository: jest.fn(), supports: jest.fn(() => false) } as any,
      true, { [repo.id]: [target] }, undefined, undefined, onEdit,
    ) as any
    const accept = jest.spyOn(dialog, 'accept')
    act(() => dialog.render())
    const pen = dialog.contentNode.querySelector('[aria-label="Edit export Example export"]')
    expect(pen).not.toBeNull()
    expect(pen.parentElement.querySelector('.data-repo-selector__export-title')?.textContent)
      .toBe('Example export')
    await act(async () => pen.click())
    expect(onEdit).toHaveBeenCalledWith(repo, target)
    expect(accept).not.toHaveBeenCalled()
    act(() => dialog.reactRoot.unmount())
  })

  it('warns when a legacy repository has no repository type', () => {
    const dialog = renderDialog([repository()])
    const warning = dialog.contentNode.querySelector('[role="alert"]') as HTMLDivElement

    expect(warning).not.toBeNull()
    expect(warning.textContent).toContain('Repository type required')
    expect(warning.textContent).toContain(
      'Operations are unavailable for those repositories.',
    )

    act(() => dialog.reactRoot.unmount())
  })

  it('marks only repository rows that have no repository type', () => {
    const dialog = renderDialog([repository(), {
      ...repository('arp'),
      id: 'repository-2',
      title: 'Configured repository',
    }])
    const indicators = dialog.contentNode.querySelectorAll(
      '.data-repo-selector__missing-type-indicator',
    )

    expect(indicators).toHaveLength(1)
    expect(indicators[0].getAttribute('title')).toBe(
      'Repository type is missing from this repository configuration.',
    )
    expect(indicators[0].parentElement?.textContent).toContain('Legacy repository')

    act(() => dialog.reactRoot.unmount())
  })

  it('keeps the warning until every repository has a type', () => {
    const dialog = renderDialog([repository('arp'), {
      ...repository('   '),
      id: 'repository-2',
    }])

    expect(dialog.contentNode.querySelector('[role="alert"]')).not.toBeNull()

    dialog.repositories = [repository('arp'), {
      ...repository('dataverse'),
      id: 'repository-2',
    }]
    act(() => dialog.render())

    expect(dialog.contentNode.querySelector('[role="alert"]')).toBeNull()

    act(() => dialog.reactRoot.unmount())
  })
})
