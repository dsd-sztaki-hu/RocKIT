/** @jest-environment jsdom */

// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'
import {
  GoogleDriveStatusBarContribution,
  RefreshGoogleDriveCommand,
} from '../src/browser/google-drive-status-bar-contribution'

interface TestableContribution {
  refresh(showChecking?: boolean): Promise<void>
  lastCheckedAt?: number
  workspaceService: {
    workspace?: { resource: URI; name: string }
  }
  dataSourceService: {
    getAll(): readonly URI[]
  }
  connectionStatus: {
    check(
      resourceUri: string,
      showChecking?: boolean,
    ): Promise<{ state: 'connected' }>
  }
  remoteChangeMonitor: {
    check(resource: URI, revealPending?: boolean): Promise<void>
    clear(): void
  }
  googleDriveFileSystem: {
    retainWorkspaceSnapshots(resources: readonly URI[]): void
    refreshWorkspace(resource: URI): Promise<void>
  }
  statusBar: {
    setElement(id: string, entry: unknown): Promise<void>
    removeElement(id: string): Promise<void>
  }
}

const DRIVE_A = new URI('gdrive://drive/folder-a/Drive-A')
const DRIVE_B = new URI('gdrive://drive/folder-b/Drive-B')

afterEach(() => jest.restoreAllMocks())

const createContribution = (
  workspace: { resource: URI; name: string } | undefined,
  sources: URI[],
): {
  contribution: TestableContribution
  check: jest.Mock
  clearRemoteChange: jest.Mock
  checkRemoteChange: jest.Mock
  refreshWorkspace: jest.Mock
  retainWorkspaceSnapshots: jest.Mock
  removeStatus: jest.Mock
  setStatus: jest.Mock
} => {
  const contribution =
    new GoogleDriveStatusBarContribution() as unknown as TestableContribution
  const check = jest.fn(async () => ({ state: 'connected' as const }))
  const clearRemoteChange = jest.fn()
  const checkRemoteChange = jest.fn(async () => undefined)
  const refreshWorkspace = jest.fn(async () => undefined)
  const retainWorkspaceSnapshots = jest.fn()
  const removeStatus = jest.fn(async () => undefined)
  const setStatus = jest.fn(async () => undefined)

  contribution.workspaceService = { workspace }
  contribution.dataSourceService = { getAll: () => sources }
  contribution.connectionStatus = { check }
  Object.defineProperty(contribution.connectionStatus, 'current', {
    get: () => ({ state: 'connected' as const }),
  })
  contribution.remoteChangeMonitor = {
    check: checkRemoteChange,
    clear: clearRemoteChange,
  }
  contribution.googleDriveFileSystem = {
    retainWorkspaceSnapshots,
    refreshWorkspace,
  }
  contribution.statusBar = {
    setElement: setStatus,
    removeElement: removeStatus,
  }

  return {
    contribution,
    check,
    clearRemoteChange,
    checkRemoteChange,
    refreshWorkspace,
    retainWorkspaceSnapshots,
    removeStatus,
    setStatus,
  }
}

describe('GoogleDriveStatusBarContribution data-source monitoring', () => {
  test('refreshes every mounted Drive data source for a local workspace', async () => {
    const checkedAt = new Date('2026-11-06T10:15:00Z').getTime()
    jest.spyOn(Date, 'now').mockReturnValue(checkedAt)
    const fixture = createContribution(
      { resource: new URI('file:///workspace'), name: 'Local workspace' },
      [DRIVE_A, new URI('file:///local-source'), DRIVE_B],
    )

    await fixture.contribution.refresh()

    expect(fixture.check).toHaveBeenCalledWith(DRIVE_A.toString(), false)
    expect(fixture.retainWorkspaceSnapshots).toHaveBeenCalledWith([
      DRIVE_A,
      DRIVE_B,
    ])
    expect(fixture.refreshWorkspace.mock.calls.map(([uri]) => uri)).toEqual([
      DRIVE_A,
      DRIVE_B,
    ])
    expect(fixture.clearRemoteChange).toHaveBeenCalledTimes(1)
    expect(fixture.checkRemoteChange).not.toHaveBeenCalled()
    expect(fixture.setStatus).toHaveBeenCalledTimes(1)
    expect(fixture.contribution.lastCheckedAt).toBe(checkedAt)
    const statusEntry = fixture.setStatus.mock.calls[0][1] as {
      command?: string
      text?: string
      tooltip?: string
    }
    expect(statusEntry.command).toBe(RefreshGoogleDriveCommand.id)
    expect(statusEntry.text).toContain('$(refresh)')
    expect(statusEntry.tooltip).toContain('Click to refresh now')
  })

  test('deduplicates the active Drive workspace and monitors added sources too', async () => {
    const fixture = createContribution(
      { resource: DRIVE_A, name: 'Drive A' },
      [DRIVE_A, DRIVE_B],
    )

    await fixture.contribution.refresh()

    expect(fixture.refreshWorkspace.mock.calls.map(([uri]) => uri)).toEqual([
      DRIVE_A,
      DRIVE_B,
    ])
    expect(fixture.checkRemoteChange).toHaveBeenCalledWith(DRIVE_A, false)
    expect(fixture.clearRemoteChange).not.toHaveBeenCalled()
  })

  test('does not lock refresh while a remote-change decision is open', async () => {
    const fixture = createContribution(
      { resource: DRIVE_A, name: 'Drive A' },
      [DRIVE_A],
    )
    fixture.checkRemoteChange.mockImplementation(
      () => new Promise<void>(() => undefined),
    )

    await fixture.contribution.refresh(true)
    await fixture.contribution.refresh(true)

    expect(fixture.check).toHaveBeenCalledTimes(2)
    expect(fixture.refreshWorkspace).toHaveBeenCalledTimes(2)
    expect(fixture.checkRemoteChange).toHaveBeenCalledTimes(2)
  })

  test('stops monitoring and removes the status when no Drive roots remain', async () => {
    const fixture = createContribution(
      { resource: new URI('file:///workspace'), name: 'Local workspace' },
      [new URI('file:///local-source')],
    )

    await fixture.contribution.refresh()

    expect(fixture.retainWorkspaceSnapshots).toHaveBeenCalledWith([])
    expect(fixture.check).not.toHaveBeenCalled()
    expect(fixture.refreshWorkspace).not.toHaveBeenCalled()
    expect(fixture.removeStatus).toHaveBeenCalledTimes(1)
  })

  test('manual refresh shows checking and failed tree refreshes keep the old timestamp', async () => {
    const fixture = createContribution(undefined, [DRIVE_A, DRIVE_B])
    fixture.contribution.lastCheckedAt = 123
    fixture.refreshWorkspace.mockRejectedValueOnce(new Error('temporary failure'))
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)

    await fixture.contribution.refresh(true)

    expect(fixture.check).toHaveBeenCalledWith(DRIVE_A.toString(), true)
    expect(fixture.contribution.lastCheckedAt).toBe(123)
    expect(warn).toHaveBeenCalled()
  })

  test('shows a spinning status while a manual tree refresh is running', async () => {
    const fixture = createContribution(undefined, [DRIVE_A])
    let finishRefresh!: () => void
    const pendingRefresh = new Promise<void>((resolve) => {
      finishRefresh = resolve
    })
    fixture.refreshWorkspace.mockReturnValue(pendingRefresh)

    const refresh = fixture.contribution.refresh(true)
    await Promise.resolve()
    await Promise.resolve()

    expect(fixture.setStatus.mock.calls.some(([, entry]) =>
      (entry as { text?: string }).text?.includes('$(sync~spin)'),
    )).toBe(true)

    finishRefresh()
    await refresh
  })
})
