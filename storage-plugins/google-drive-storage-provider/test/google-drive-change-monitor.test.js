// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const assert = require('node:assert/strict')

const {
  CHANGE_MONITOR_STATE_KEY,
  GoogleDriveChangeMonitor,
  REPORT_CHANGES_COMMAND,
} = require('../src/google-drive-change-monitor')

const ROOT = {
  providerId: 'google-drive',
  accountId: 'account-1',
  rootId: 'root-1',
}

function uri(path = '/root-1/Workspace') {
  return {
    scheme: 'gdrive',
    authority: 'drive',
    path,
    with: ({ path: nextPath }) => uri(nextPath),
    toString() {
      return `gdrive://drive${this.path}`
    },
  }
}

function createFixture({ storedState, pages = [], existingWatchers = [] } = {}) {
  const values = new Map()
  if (storedState) values.set(CHANGE_MONITOR_STATE_KEY, storedState)
  const globalState = {
    get: jest.fn((key) => values.get(key)),
    update: jest.fn(async (key, value) => values.set(key, value)),
  }
  let watchListener
  const fileSystemProvider = {
    watchers: new Set(existingWatchers),
    onDidChangeWatch: jest.fn((listener) => {
      watchListener = listener
      return { dispose: jest.fn() }
    }),
    fireChanges: jest.fn(),
    withPath: jest.fn((resource, path) => resource.with({ path })),
  }
  const synchronizationService = {
    accountId: 'account-1',
    getChanges: jest.fn(
      async () =>
        pages.shift() ?? {
          changes: [],
          nextCursor: 'gdrive:cursor-default',
          checkedAt: 1_794_412_800_000,
        },
    ),
    exportRootState: jest.fn((root) => ({ version: 1, root, marker: 'state' })),
    restoreRootState: jest.fn(() => true),
  }
  const executeCommand = jest.fn(async () => undefined)
  let intervalCallback
  const timer = { unref: jest.fn() }
  const clearInterval = jest.fn()
  const monitor = new GoogleDriveChangeMonitor(
    {
      FileChangeType: { Changed: 1, Created: 2, Deleted: 3 },
      commands: { executeCommand },
    },
    { globalState },
    synchronizationService,
    fileSystemProvider,
    {
      setInterval: (callback) => {
        intervalCallback = callback
        return timer
      },
      clearInterval,
    },
  )
  monitor.start()
  return {
    clearInterval,
    executeCommand,
    fileSystemProvider,
    globalState,
    interval: () => intervalCallback(),
    monitor,
    synchronizationService,
    values,
    watch: (type = 'added') =>
      watchListener({
        type,
        rootId: ROOT.rootId,
        rootPath: '/root-1/Workspace',
        rootUri: uri(),
      }),
  }
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (predicate()) return
    await new Promise((resolve) => setImmediate(resolve))
  }
  throw new Error('Timed out waiting for monitor work.')
}

describe('GoogleDriveChangeMonitor', () => {
  test('adopts a filesystem watch established while the plugin was activating', async () => {
    const fixture = createFixture({
      existingWatchers: [
        {
          rootId: ROOT.rootId,
          rootPath: '/root-1/Workspace',
          rootUri: uri(),
        },
      ],
    })
    await waitFor(() => fixture.executeCommand.mock.calls.length === 1)

    assert.deepEqual(fixture.synchronizationService.getChanges.mock.calls[0][0], {
      root: ROOT,
    })
    fixture.monitor.dispose()
  })

  test('polls only a mounted root, reports generic changes, and refreshes its filesystem', async () => {
    const changes = [
      {
        kind: 'created',
        identity: { ...ROOT, fileId: 'created', revision: 'r1', path: '/new.txt' },
        resourceKind: 'file',
      },
      {
        kind: 'modified',
        identity: { ...ROOT, fileId: 'modified', revision: 'r2', path: '/edit.txt' },
        resourceKind: 'file',
        previousRevision: 'r1',
      },
      {
        kind: 'moved',
        identity: { ...ROOT, fileId: 'moved', revision: 'r3', path: '/b/move.txt' },
        resourceKind: 'file',
        previousPath: '/a/move.txt',
        previousRevision: 'r2',
      },
      {
        kind: 'deleted',
        identity: { ...ROOT, fileId: 'deleted', revision: 'r4', path: '/gone.txt' },
        resourceKind: 'file',
      },
    ]
    const page = {
      changes,
      nextCursor: 'gdrive:cursor-1',
      checkedAt: 1_794_412_800_000,
    }
    const fixture = createFixture({ pages: [page] })
    assert.equal(fixture.synchronizationService.getChanges.mock.calls.length, 0)

    fixture.watch()
    await waitFor(() => fixture.executeCommand.mock.calls.length === 1)

    assert.deepEqual(fixture.synchronizationService.getChanges.mock.calls[0][0], {
      root: ROOT,
    })
    expect(fixture.executeCommand.mock.calls[0]).toEqual([
      REPORT_CHANGES_COMMAND,
      { providerId: 'google-drive', root: ROOT, page },
    ])
    assert.deepEqual(
      fixture.fileSystemProvider.fireChanges.mock.calls[0][0].map((event) => [
        event.type,
        event.uri.path,
      ]),
      [
        [2, '/root-1/Workspace/new.txt'],
        [1, '/root-1/Workspace/edit.txt'],
        [3, '/root-1/Workspace/a/move.txt'],
        [2, '/root-1/Workspace/b/move.txt'],
        [3, '/root-1/Workspace/gone.txt'],
      ],
    )
    const stored = fixture.values.get(CHANGE_MONITOR_STATE_KEY)
    assert.equal(stored.roots[0].cursor, 'gdrive:cursor-1')
    assert.deepEqual(stored.roots[0].root, ROOT)
    fixture.monitor.dispose()
  })

  test('drains all immediately available pages and advances the durable cursor', async () => {
    const first = {
      changes: [],
      nextCursor: 'gdrive:cursor-1',
      hasMore: true,
      checkedAt: 1,
    }
    const second = {
      changes: [],
      nextCursor: 'gdrive:cursor-2',
      checkedAt: 2,
    }
    const fixture = createFixture({ pages: [first, second] })
    fixture.watch()
    await waitFor(() => fixture.executeCommand.mock.calls.length === 2)

    expect(fixture.synchronizationService.getChanges.mock.calls).toEqual([
      [{ root: ROOT }],
      [{ root: ROOT, cursor: 'gdrive:cursor-1' }],
    ])
    assert.equal(
      fixture.values.get(CHANGE_MONITOR_STATE_KEY).roots[0].cursor,
      'gdrive:cursor-2',
    )
    fixture.monitor.dispose()
  })

  test('does not commit a cursor until the host accepts its change report', async () => {
    const page = { changes: [], nextCursor: 'gdrive:cursor-1', checkedAt: 1 }
    const fixture = createFixture({ pages: [page, page] })
    fixture.executeCommand.mockRejectedValueOnce(new Error('Host unavailable.'))
    fixture.watch()
    await waitFor(() => fixture.monitor.lastErrors.size === 1)
    assert.equal(fixture.values.has(CHANGE_MONITOR_STATE_KEY), false)

    await fixture.monitor.checkAll()
    assert.equal(fixture.executeCommand.mock.calls.length, 2)
    assert.equal(
      fixture.values.get(CHANGE_MONITOR_STATE_KEY).roots[0].cursor,
      'gdrive:cursor-1',
    )
    fixture.monitor.dispose()
  })

  test('restores a persisted snapshot and resumes a mounted root from its cursor', async () => {
    const persisted = {
      version: 1,
      roots: [
        {
          root: ROOT,
          cursor: 'gdrive:stored',
          state: { version: 1, root: ROOT, marker: 'persisted' },
        },
      ],
    }
    const fixture = createFixture({ storedState: persisted })
    fixture.watch()
    await waitFor(() => fixture.executeCommand.mock.calls.length === 1)

    expect(fixture.synchronizationService.restoreRootState.mock.calls).toEqual([
      [persisted.roots[0].state],
    ])
    assert.deepEqual(fixture.synchronizationService.getChanges.mock.calls[0][0], {
      root: ROOT,
      cursor: 'gdrive:stored',
    })
    fixture.monitor.dispose()
  })

  test('stops polling an unmounted root and keeps operation responses non-duplicated', async () => {
    const fixture = createFixture()
    const page = await fixture.monitor.getChanges({ root: ROOT })
    assert.equal(page.nextCursor, 'gdrive:cursor-default')
    assert.equal(fixture.executeCommand.mock.calls.length, 0)

    fixture.watch()
    await waitFor(() => fixture.executeCommand.mock.calls.length === 1)
    fixture.watch('removed')
    const checksBefore = fixture.synchronizationService.getChanges.mock.calls.length
    fixture.interval()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(
      fixture.synchronizationService.getChanges.mock.calls.length,
      checksBefore,
    )

    fixture.monitor.dispose()
    assert.equal(fixture.clearInterval.mock.calls.length, 1)
  })

  test('manually refreshes a selected root before a filesystem watch exists', async () => {
    const page = {
      changes: [],
      nextCursor: 'gdrive:manual-cursor',
      checkedAt: 1_794_412_800_000,
    }
    const fixture = createFixture({ pages: [page] })

    await fixture.monitor.refreshRoots([ROOT])

    expect(fixture.synchronizationService.getChanges.mock.calls).toEqual([
      [{ root: ROOT }],
    ])
    expect(fixture.executeCommand.mock.calls).toEqual([
      [
        REPORT_CHANGES_COMMAND,
        { providerId: 'google-drive', root: ROOT, page },
      ],
    ])
    assert.equal(fixture.fileSystemProvider.fireChanges.mock.calls.length, 0)
    assert.equal(
      fixture.values.get(CHANGE_MONITOR_STATE_KEY).roots[0].cursor,
      'gdrive:manual-cursor',
    )
    fixture.monitor.dispose()
  })
})
