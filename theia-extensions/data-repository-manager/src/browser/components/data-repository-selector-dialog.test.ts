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
  it.each(['signed-out', 'expired', 'unavailable'])('keeps operations open when provider authentication is %s', async mode => {
    const repo = repository('rohub')
    const check = jest.fn().mockResolvedValue(mode === 'expired'
      ? { authenticated: true, expirationDate: '2000-01-01T00:00:00Z' }
      : { authenticated: false })
    if (mode === 'unavailable') check.mockRejectedValue(new Error('Authentication service unavailable'))
    const dialog = new DataRepositorySelectorDialog([repo], {
      onDidChange: jest.fn(() => ({ dispose: jest.fn() })),
    } as any, {
      getProviderForRepository: () => ({ displayName: 'ROHub', connection: { authentication: 'provider' },
        operations: { authenticationStatus: 'rockit.rohub.authenticationStatus' } }),
      executeForRepository: check, supports: () => false,
    } as any) as any
    const accept = jest.spyOn(dialog, 'accept').mockImplementation(() => undefined)
    await act(async () => dialog.handleSelect(repo))
    expect(accept).not.toHaveBeenCalled()
    expect(dialog.value).toBeUndefined()
    expect(dialog.contentNode.querySelector('[role="alert"]')?.textContent).toContain(mode === 'unavailable'
      ? 'Could not check sign-in status' : 'Sign in to ROHub')
    // Sign in and retry in the same dialog; no window needs to be reopened.
    check.mockResolvedValue({ authenticated: true })
    await act(async () => dialog.handleSelect(repo))
    expect(accept).toHaveBeenCalledTimes(1)
    expect(dialog.value).toMatchObject({ repository: repo, action: 'export' })
    act(() => dialog.reactRoot.unmount())
  })

  it('does not require provider sign-in for API-key repositories', async () => {
    const repo = repository('zenodo')
    const execute = jest.fn()
    const dialog = new DataRepositorySelectorDialog([repo], {
      onDidChange: jest.fn(() => ({ dispose: jest.fn() })),
    } as any, { getProviderForRepository: () => ({ connection: { authentication: 'apiKey' } }),
      executeForRepository: execute } as any) as any
    const accept = jest.spyOn(dialog, 'accept').mockImplementation(() => undefined)
    await dialog.handleSelect(repo)
    expect(execute).not.toHaveBeenCalled()
    expect(accept).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('offers only working local removal for job-only RoHub history (confirmed: %s)', async confirmed => {
    const repo = repository('rohub')
    const targets = ['', '11111111-1111-4111-8111-111111111111'].map((pid, index) => ({
      pid, recordId: `import:${index}`, importJobId: `job:${index}`, mappingFile: '',
      repository: repo.baseUrl, target: 'https://www.rohub.org/', datasetName: `Import ${index}`, syncType: 'create' as const,
      status: index === 0 ? 'failed' as const : 'success' as const,
    }))
    const onDelete = jest.fn(async () => confirmed)
    const dialog = new DataRepositorySelectorDialog([repo], {
      onDidChange: jest.fn(() => ({ dispose: jest.fn() })),
    } as any, { getProviderForRepository: jest.fn(), supports: (_repo: unknown, operation: string) => operation === 'delete' } as any,
    true, { [repo.id]: targets }, undefined, onDelete) as any
    act(() => dialog.render())
    const remove = dialog.contentNode.querySelector('[aria-label="Remove local export entry for Import 0"]') as HTMLButtonElement
    expect(remove.title).toBe('Remove local export entry')
    expect(dialog.contentNode.querySelector('[aria-label="Delete options for Import 0"]')).toBeNull()
    await act(async () => remove.click())
    expect(onDelete).toHaveBeenCalledWith(repo, targets[0], 'unlink')
    expect(dialog.contentNode.querySelector('[role="menuitem"]')).toBeNull()
    expect(dialog.contentNode.querySelectorAll('.data-repo-selector__export-item')).toHaveLength(confirmed ? 1 : 2)
    act(() => (dialog.contentNode.querySelector('[aria-label="Delete options for Import 1"]') as HTMLButtonElement).click())
    expect((dialog.contentNode.querySelector('.data-repo-selector__delete-menu-danger') as HTMLButtonElement).disabled).toBe(false)
    act(() => dialog.reactRoot.unmount())
  })
  it('allows ROHub update only for targets with a confirmed Research Object ID', () => {
    const repo = repository('rohub')
    const targets = ['', '11111111-1111-4111-8111-111111111111'].map((pid, index) => ({
      pid, recordId: `import:${index}`, importJobId: `job:${index}`, mappingFile: '',
      repository: repo.baseUrl, target: 'https://www.rohub.org/', datasetName: `Import ${index}`, syncType: 'create' as const,
    }))
    const dialog = new DataRepositorySelectorDialog([repo], {
      onDidChange: jest.fn(() => ({ dispose: jest.fn() })),
    } as any, { getProviderForRepository: jest.fn(), supports: (_repo: unknown, operation: string) => operation === 'update' } as any,
    true, { [repo.id]: targets }) as any
    act(() => dialog.render())
    const unknown = dialog.contentNode.querySelector('[aria-label="Upload updates to Import 0"]') as HTMLButtonElement
    const known = dialog.contentNode.querySelector('[aria-label="Upload updates to Import 1"]') as HTMLButtonElement
    expect(unknown.disabled).toBe(true)
    expect(unknown.title).toContain('Link the existing Research Object')
    expect(known.disabled).toBe(false)
    act(() => dialog.reactRoot.unmount())
  })
  it('places the sign-in status between the repository title and edit button', async () => {
    const repo = repository('rohub')
    const dialog = new DataRepositorySelectorDialog([repo], {
      onDidChange: jest.fn(() => ({ dispose: jest.fn() })),
    } as any, {
      getProviderForRepository: () => ({ displayName: 'ROHub', connection: { authentication: 'provider' },
        operations: { authenticationStatus: 'rockit.rohub.authenticationStatus' } }),
      supports: () => false,
      executeForRepository: jest.fn().mockResolvedValue({ authenticated: true }),
    } as any) as any
    await act(async () => dialog.render())
    const indicator = dialog.contentNode.querySelector('.repository-authentication-indicator')
    expect(indicator.className).toContain('--signed-in')
    expect(indicator.previousElementSibling.textContent).toBe(repo.title)
    expect(indicator.nextElementSibling.className).toContain('data-repo-selector__edit-repository')
    act(() => dialog.reactRoot.unmount())
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('lists independent RoHub import jobs without a crosswalk-edit action', async () => {
    const repo = repository('rohub')
    const targets = ['a', 'b'].map(id => ({ recordId: `rohub-import:${id}`, importJobId: id,
      pid: '', mappingFile: '', repository: repo.baseUrl, target: `https://api.rohub.org/api/jobs/${id}/`,
      datasetName: `Import ${id}`, syncType: 'create' as const,
    }))
    const dialog = new DataRepositorySelectorDialog([repo], {
      onDidChange: jest.fn(() => ({ dispose: jest.fn() })),
    } as any, { getProviderForRepository: jest.fn(), supports: () => false } as any,
    true, { [repo.id]: targets }, undefined, async () => true, async () => true) as any
    act(() => dialog.render())
    expect(dialog.contentNode.querySelectorAll('.data-repo-selector__export-item')).toHaveLength(2)
    expect(dialog.contentNode.querySelector('.data-repo-selector__export-url')?.textContent).toBe('Open ROHub')
    expect(dialog.contentNode.querySelector('[aria-label="Edit export Import a"]')).toBeNull()
    await act(async () => dialog.handleDeleteExport(repo, targets[0], 'unlink'))
    expect(dialog.contentNode.querySelectorAll('.data-repo-selector__export-item')).toHaveLength(1)
    expect(dialog.contentNode.querySelector('.data-repo-selector__export-title')?.textContent).toBe('Import b')
    act(() => dialog.reactRoot.unmount())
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
