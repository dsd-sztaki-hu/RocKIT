// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const PROVIDER_ID = 'google-drive'
const CHANGE_MONITOR_STATE_KEY = 'rockit.googleDrive.changeMonitor'
const REPORT_CHANGES_COMMAND = 'rockit.remoteStorage.reportChanges'
const DEFAULT_POLL_INTERVAL_MS = 60_000

/**
 * Owns mounted-root polling and durable Drive change cursors.
 *
 * The monitor deliberately stops at provider-neutral change reports. Merge and
 * conflict decisions remain application-owned.
 */
class GoogleDriveChangeMonitor {
  constructor(vscode, context, synchronizationService, fileSystemProvider, options = {}) {
    this.vscode = vscode
    this.context = context
    this.synchronizationService = synchronizationService
    this.fileSystemProvider = fileSystemProvider
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.setInterval = options.setInterval ?? globalThis.setInterval
    this.clearInterval = options.clearInterval ?? globalThis.clearInterval
    this.activeRoots = new Map()
    this.storedRoots = new Map()
    this.restoredRoots = new Set()
    this.queues = new Map()
    this.lastErrors = new Map()
    this.persistQueue = Promise.resolve()
    this.watchSubscription = undefined
    this.timer = undefined
    this.started = false
    this.disposed = false
  }

  start() {
    if (this.started || this.disposed) return
    this.started = true
    this.restorePersistedRoots()
    this.watchSubscription = this.fileSystemProvider.onDidChangeWatch((change) =>
      this.handleWatchChange(change),
    )
    for (const watcher of this.fileSystemProvider.watchers ?? []) {
      this.handleWatchChange({
        type: 'added',
        rootId: watcher.rootId,
        rootPath: watcher.rootPath,
        rootUri: watcher.rootUri,
      })
    }
    this.timer = this.setInterval(() => {
      void this.checkAll()
    }, this.pollIntervalMs)
    this.timer?.unref?.()
  }

  async getChanges(input) {
    const root = this.rootReference(input?.root?.rootId, input?.root?.accountId)
    const key = this.rootKey(root)
    return this.enqueue(key, async () => {
      this.ensureRestored(key)
      const page = await this.synchronizationService.getChanges({ ...input, root })
      if (this.activeRoots.has(key)) this.emitFileChanges(key, page.changes)
      await this.commit(root, page.nextCursor)
      this.lastErrors.delete(key)
      return page
    })
  }

  async checkAll() {
    const checks = [...this.activeRoots.keys()].map((key) => this.checkRoot(key))
    await Promise.allSettled(checks)
  }

  async refreshRoots(roots) {
    if (!Array.isArray(roots) || roots.length === 0) {
      throw new Error('At least one mounted Google Drive root is required.')
    }
    const selectedRoots = new Map()
    for (const value of roots) {
      const root = this.rootReference(value?.rootId, value?.accountId)
      selectedRoots.set(this.rootKey(root), root)
    }
    // A workspace or data source can be selected before Theia establishes its
    // filesystem watcher (and an unexpanded data source may never need one).
    // Manual refresh is an explicit root selection, so it must not depend on
    // watcher timing. File events are still emitted when a watcher is active.
    const results = await Promise.allSettled(
      [...selectedRoots].map(([key, root]) => this.checkReference(key, root, false)),
    )
    const failed = results.find((result) => result.status === 'rejected')
    if (failed?.status === 'rejected') throw failed.reason
  }

  checkRoot(key) {
    return this.checkReference(key, undefined, true)
  }

  checkReference(key, selectedRoot, requireActiveWatch) {
    return this.enqueue(key, async () => {
      const active = this.activeRoots.get(key)
      if (requireActiveWatch && !active) return
      const root = active?.root ?? selectedRoot
      if (!root) return
      this.ensureRestored(key)
      let cursor = this.storedRoots.get(key)?.cursor
      do {
        const page = await this.synchronizationService.getChanges({
          root,
          ...(cursor ? { cursor } : {}),
        })
        if (requireActiveWatch && !this.activeRoots.has(key)) return
        await this.vscode.commands.executeCommand(REPORT_CHANGES_COMMAND, {
          providerId: PROVIDER_ID,
          root,
          page,
        })
        this.emitFileChanges(key, page.changes)
        cursor = page.nextCursor
        await this.commit(root, cursor)
        this.lastErrors.delete(key)
        if (!page.hasMore) break
      } while (!requireActiveWatch || this.activeRoots.has(key))
    }).catch((error) => {
      this.lastErrors.set(key, error)
      throw error
    })
  }

  handleWatchChange(change) {
    let root
    try {
      root = this.rootReference(change?.rootId)
    } catch {
      return
    }
    const key = this.rootKey(root)
    if (change.type === 'added') {
      const active = this.activeRoots.get(key)
      if (active) {
        active.references += 1
      } else {
        this.activeRoots.set(key, {
          root,
          rootPath: change.rootPath,
          rootUri: change.rootUri,
          references: 1,
        })
        void this.checkRoot(key).catch(() => undefined)
      }
      return
    }
    if (change.type !== 'removed') return
    const active = this.activeRoots.get(key)
    if (!active) return
    active.references -= 1
    if (active.references <= 0) this.activeRoots.delete(key)
  }

  ensureRestored(key) {
    if (this.restoredRoots.has(key)) return
    this.restoredRoots.add(key)
    const state = this.storedRoots.get(key)?.state
    if (state && !this.synchronizationService.restoreRootState(state)) {
      this.storedRoots.delete(key)
    }
  }

  async commit(root, cursor) {
    const key = this.rootKey(root)
    this.storedRoots.set(key, {
      root: copy(root),
      cursor,
      state: this.synchronizationService.exportRootState(root),
    })
    const persist = async () => {
      await this.context.globalState.update(CHANGE_MONITOR_STATE_KEY, {
        version: 1,
        roots: [...this.storedRoots.values()].map((entry) => copy(entry)),
      })
    }
    this.persistQueue = this.persistQueue.catch(() => undefined).then(persist)
    await this.persistQueue
  }

  restorePersistedRoots() {
    const value = this.context.globalState.get(CHANGE_MONITOR_STATE_KEY)
    if (!value || value.version !== 1 || !Array.isArray(value.roots)) return
    for (const entry of value.roots) {
      try {
        const root = this.rootReference(entry?.root?.rootId, entry?.root?.accountId)
        if (typeof entry.cursor !== 'string' || !entry.state) continue
        this.storedRoots.set(this.rootKey(root), {
          root,
          cursor: entry.cursor,
          state: copy(entry.state),
        })
      } catch {
        // Ignore malformed or account-mismatched persisted roots.
      }
    }
  }

  emitFileChanges(key, changes) {
    const active = this.activeRoots.get(key)
    if (!active || changes.length === 0) return
    const events = []
    for (const change of changes) {
      const currentUri = this.uriForPath(active, change.identity.path)
      if (change.kind === 'created') {
        events.push({ type: this.vscode.FileChangeType.Created, uri: currentUri })
      } else if (change.kind === 'modified') {
        events.push({ type: this.vscode.FileChangeType.Changed, uri: currentUri })
      } else if (change.kind === 'deleted') {
        events.push({ type: this.vscode.FileChangeType.Deleted, uri: currentUri })
      } else if (change.kind === 'renamed' || change.kind === 'moved') {
        events.push({
          type: this.vscode.FileChangeType.Deleted,
          uri: this.uriForPath(active, change.previousPath),
        })
        events.push({ type: this.vscode.FileChangeType.Created, uri: currentUri })
      }
    }
    if (events.length > 0) this.fileSystemProvider.fireChanges(events)
  }

  uriForPath(active, path) {
    const suffix = path === '/' ? '' : path
    return this.fileSystemProvider.withPath(active.rootUri, `${active.rootPath}${suffix}`)
  }

  rootReference(rootId, accountId) {
    if (typeof rootId !== 'string' || !rootId.trim()) {
      throw new Error('A Google Drive root ID is required.')
    }
    const configuredAccount = this.synchronizationService.accountId
    const normalizedAccount =
      typeof accountId === 'string' && accountId.trim()
        ? accountId.trim()
        : configuredAccount
    if (
      configuredAccount &&
      normalizedAccount &&
      normalizedAccount !== configuredAccount
    ) {
      throw new Error('The Google Drive root belongs to a different account.')
    }
    return {
      providerId: PROVIDER_ID,
      rootId: rootId.trim(),
      ...(normalizedAccount ? { accountId: normalizedAccount } : {}),
    }
  }

  rootKey(root) {
    return JSON.stringify([root.accountId ?? '', root.rootId])
  }

  enqueue(key, action) {
    const previous = this.queues.get(key) ?? Promise.resolve()
    const current = previous.catch(() => undefined).then(action)
    this.queues.set(key, current)
    const cleanup = () => {
      if (this.queues.get(key) === current) this.queues.delete(key)
    }
    void current.then(cleanup, cleanup)
    return current
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    if (this.timer !== undefined) this.clearInterval(this.timer)
    this.watchSubscription?.dispose()
    this.activeRoots.clear()
  }
}

function copy(value) {
  return JSON.parse(JSON.stringify(value))
}

module.exports = {
  CHANGE_MONITOR_STATE_KEY,
  DEFAULT_POLL_INTERVAL_MS,
  GoogleDriveChangeMonitor,
  REPORT_CHANGES_COMMAND,
}
