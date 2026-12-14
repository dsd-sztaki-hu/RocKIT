// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

export type RemoteMergeResult =
  | {
      status: 'merged'
      value: unknown
      localChangeCount: number
      remoteChangeCount: number
      changes: RemoteChangeEntry[]
    }
  | {
      status: 'conflict'
      value: unknown
      conflictingPaths: string[]
      localChangeCount: number
      remoteChangeCount: number
      changes: RemoteChangeEntry[]
    }

export type RemoteFieldResolution =
  | { source: 'local' }
  | { source: 'remote' }
  | { source: 'custom'; value: unknown }

export interface RemoteChangeEntry {
  path: string
  entityId?: string
  entityLabel?: string
  property?: string
  kind: 'added' | 'removed' | 'modified'
  source: 'local' | 'remote' | 'both' | 'conflict'
  baseValue?: unknown
  localValue?: unknown
  remoteValue?: unknown
  resultValue?: unknown
}

const MISSING = Symbol('missing JSON value')
type MergeValue = unknown | typeof MISSING

interface MergeContext {
  readonly conflictingPaths: Set<string>
  readonly resolutions: Readonly<Record<string, RemoteFieldResolution>>
}

/**
 * Performs a three-way JSON merge. Objects are merged property-by-property and
 * arrays of JSON-LD objects are merged by stable `@id`. Other arrays are kept
 * deliberately conservative because their item order can carry meaning.
 */
export function mergeRemoteRoCrate(
  base: unknown,
  local: unknown,
  remote: unknown,
  resolutions: Readonly<Record<string, RemoteFieldResolution>> = {},
): RemoteMergeResult {
  const context: MergeContext = {
    conflictingPaths: new Set<string>(),
    resolutions,
  }
  const value = mergeValue(base, local, remote, '', context)
  const conflictingPaths = [...context.conflictingPaths].sort()
  const changes = collectRemoteChanges(
    base,
    local,
    remote,
    value === MISSING ? undefined : value,
    conflictingPaths,
  )
  if (context.conflictingPaths.size > 0 || value === MISSING) {
    return {
      status: 'conflict',
      value: value === MISSING ? undefined : value,
      conflictingPaths,
      localChangeCount: countChangedLeaves(base, local),
      remoteChangeCount: countChangedLeaves(base, remote),
      changes,
    }
  }
  return {
    status: 'merged',
    value,
    localChangeCount: countChangedLeaves(base, local),
    remoteChangeCount: countChangedLeaves(base, remote),
    changes,
  }
}

interface SideChange {
  path: string
  entityId?: string
  entityLabel?: string
  property?: string
  kind: 'added' | 'removed' | 'modified'
  baseValue?: unknown
  value?: unknown
}

interface EntityContext {
  entityId?: string
  entityLabel?: string
}

export function collectRemoteChanges(
  base: unknown,
  local: unknown,
  remote: unknown,
  merged?: unknown,
  conflictingPaths: readonly string[] = [],
): RemoteChangeEntry[] {
  const localChanges = new Map(
    collectSideChanges(base, local).map((change) => [change.path, change]),
  )
  const remoteChanges = new Map(
    collectSideChanges(base, remote).map((change) => [change.path, change]),
  )
  const paths = new Set([...localChanges.keys(), ...remoteChanges.keys()])
  const entries: RemoteChangeEntry[] = []

  for (const path of [...paths].sort()) {
    const localChange = localChanges.get(path)
    const remoteChange = remoteChanges.get(path)
    const reference = remoteChange ?? localChange
    if (!reference) {
      continue
    }
    const conflicts = conflictingPaths.includes(path)
    const sameChange = Boolean(
      localChange &&
        remoteChange &&
        localChange.kind === remoteChange.kind &&
        jsonEqual(localChange.value as MergeValue, remoteChange.value as MergeValue),
    )
    const source: RemoteChangeEntry['source'] = conflicts
      ? 'conflict'
      : localChange && remoteChange
        ? sameChange
          ? 'both'
          : 'conflict'
        : remoteChange
          ? 'remote'
          : 'local'
    const entry: RemoteChangeEntry = {
      path,
      entityId: reference.entityId,
      entityLabel: reference.entityLabel,
      property: reference.property,
      kind: reference.kind,
      source,
      baseValue: conflicts ? valueAtReviewPath(base, path) : reference.baseValue,
      localValue: conflicts ? valueAtReviewPath(local, path) : localChange?.value,
      remoteValue: conflicts ? valueAtReviewPath(remote, path) : remoteChange?.value,
    }
    if (source !== 'conflict') {
      entry.resultValue = valueAtReviewPath(merged, path)
    }
    entries.push(entry)
  }
  return entries
}

function collectSideChanges(base: unknown, side: unknown): SideChange[] {
  const changes: SideChange[] = []
  collectSideChange(base as MergeValue, side as MergeValue, '', {}, changes)
  return changes
}

function collectSideChange(
  base: MergeValue,
  side: MergeValue,
  path: string,
  entity: EntityContext,
  changes: SideChange[],
): void {
  if (jsonEqual(base, side)) {
    return
  }
  if (path === '/@graph' && Array.isArray(base) && Array.isArray(side)) {
    const baseById = byId(base)
    const sideById = byId(side)
    const ids = new Set([...baseById.keys(), ...sideById.keys()])
    for (const id of ids) {
      const baseEntity = baseById.get(id) ?? MISSING
      const sideEntity = sideById.get(id) ?? MISSING
      const candidate = sideEntity === MISSING ? baseEntity : sideEntity
      const label =
        isRecord(candidate) && typeof candidate.name === 'string' ? candidate.name : id
      collectSideChange(
        baseEntity,
        sideEntity,
        `${path}[@id=${JSON.stringify(id)}]`,
        { entityId: id, entityLabel: label },
        changes,
      )
    }
    return
  }
  const kind: SideChange['kind'] =
    base === MISSING ? 'added' : side === MISSING ? 'removed' : 'modified'
  if (base === MISSING || side === MISSING) {
    changes.push(createSideChange(path, entity, kind, base, side))
    return
  }
  if (isRecord(base) && isRecord(side)) {
    const keys = new Set([...Object.keys(base), ...Object.keys(side)])
    for (const key of keys) {
      if (key === '@id' && entity.entityId) {
        continue
      }
      collectSideChange(
        valueAt(base, key),
        valueAt(side, key),
        childPath(path, key),
        entity,
        changes,
      )
    }
    return
  }
  changes.push(createSideChange(path, entity, kind, base, side))
}

function createSideChange(
  path: string,
  entity: EntityContext,
  kind: SideChange['kind'],
  base: MergeValue,
  value: MergeValue,
): SideChange {
  return {
    path: path || '/',
    entityId: entity.entityId,
    entityLabel: entity.entityLabel,
    property: entity.entityId && path.includes(']/') ? propertyFromPath(path) : undefined,
    kind,
    baseValue: base === MISSING ? undefined : base,
    value: value === MISSING ? undefined : value,
  }
}

function propertyFromPath(path: string): string | undefined {
  const slash = path.lastIndexOf('/')
  if (slash < 0) {
    return undefined
  }
  return (
    path
      .slice(slash + 1)
      .replace(/~1/g, '/')
      .replace(/~0/g, '~') || undefined
  )
}

function valueAtReviewPath(value: unknown, path: string): unknown {
  if (value === undefined) {
    return undefined
  }
  const entityMatch = /^\/@graph\[@id=("(?:[^"\\]|\\.)*")\](?:\/(.*))?$/.exec(path)
  if (entityMatch && isRecord(value) && Array.isArray(value['@graph'])) {
    const id = JSON.parse(entityMatch[1]) as string
    let current: unknown = value['@graph'].find(
      (entry) => isRecord(entry) && entry['@id'] === id,
    )
    if (!entityMatch[2]) {
      return current
    }
    for (const rawSegment of entityMatch[2].split('/')) {
      const segment = rawSegment.replace(/~1/g, '/').replace(/~0/g, '~')
      current = isRecord(current) ? current[segment] : undefined
    }
    return current
  }
  if (path === '/' || path === '') {
    return value
  }
  let current: unknown = value
  for (const rawSegment of path.replace(/^\//, '').split('/')) {
    const segment = rawSegment.replace(/~1/g, '/').replace(/~0/g, '~')
    if (Array.isArray(current) && /^\d+$/.test(segment)) {
      current = current[Number(segment)]
    } else {
      current = isRecord(current) ? current[segment] : undefined
    }
  }
  return current
}

function mergeValue(
  base: MergeValue,
  local: MergeValue,
  remote: MergeValue,
  path: string,
  context: MergeContext,
): MergeValue {
  if (jsonEqual(local, remote)) {
    return local
  }
  if (jsonEqual(local, base)) {
    return remote
  }
  if (jsonEqual(remote, base)) {
    return local
  }

  if (isRecord(local) && isRecord(remote)) {
    const baseObject = isRecord(base) ? base : {}
    const result: Record<string, unknown> = {}
    const keys = new Set([
      ...Object.keys(baseObject),
      ...Object.keys(local),
      ...Object.keys(remote),
    ])
    for (const key of keys) {
      const merged = mergeValue(
        valueAt(baseObject, key),
        valueAt(local, key),
        valueAt(remote, key),
        childPath(path, key),
        context,
      )
      if (merged !== MISSING) {
        result[key] = merged
      }
    }
    return result
  }

  if (
    Array.isArray(base) &&
    Array.isArray(local) &&
    Array.isArray(remote) &&
    canMergeById(base, local, remote)
  ) {
    return mergeArraysById(base, local, remote, path, context)
  }

  const conflictPath = path || '/'
  const resolution = context.resolutions[conflictPath]
  if (resolution?.source === 'remote') {
    return remote
  }
  if (resolution?.source === 'local') {
    return local
  }
  if (resolution?.source === 'custom') {
    return resolution.value
  }
  context.conflictingPaths.add(conflictPath)
  return local
}

function mergeArraysById(
  base: unknown[],
  local: unknown[],
  remote: unknown[],
  path: string,
  context: MergeContext,
): unknown[] {
  const baseById = byId(base)
  const localById = byId(local)
  const remoteById = byId(remote)
  const ids = [
    ...baseById.keys(),
    ...[...localById.keys()].filter((id) => !baseById.has(id)),
    ...[...remoteById.keys()].filter((id) => !baseById.has(id) && !localById.has(id)),
  ]
  const merged: unknown[] = []
  for (const id of ids) {
    const value = mergeValue(
      baseById.get(id) ?? MISSING,
      localById.get(id) ?? MISSING,
      remoteById.get(id) ?? MISSING,
      `${path}[@id=${JSON.stringify(id)}]`,
      context,
    )
    if (value !== MISSING) {
      merged.push(value)
    }
  }
  return merged
}

function canMergeById(...arrays: unknown[][]): boolean {
  const values = arrays.reduce<unknown[]>(
    (allValues, array) => allValues.concat(array),
    [],
  )
  return (
    values.length > 0 &&
    values.every((value) => isRecord(value) && typeof value['@id'] === 'string') &&
    arrays.every((array) => byId(array).size === array.length)
  )
}

function byId(values: unknown[]): Map<string, Record<string, unknown>> {
  const result = new Map<string, Record<string, unknown>>()
  for (const value of values) {
    if (isRecord(value) && typeof value['@id'] === 'string') {
      result.set(value['@id'], value)
    }
  }
  return result
}

function countChangedLeaves(base: MergeValue, value: MergeValue): number {
  if (jsonEqual(base, value)) {
    return 0
  }
  if (isRecord(base) && isRecord(value)) {
    const keys = new Set([...Object.keys(base), ...Object.keys(value)])
    return [...keys].reduce(
      (count, key) => count + countChangedLeaves(valueAt(base, key), valueAt(value, key)),
      0,
    )
  }
  return 1
}

function jsonEqual(left: MergeValue, right: MergeValue): boolean {
  if (left === right) {
    return true
  }
  if (left === MISSING || right === MISSING) {
    return false
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length &&
      left.every((value, index) => jsonEqual(value, right[index]))
    )
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left).sort()
    const rightKeys = Object.keys(right).sort()
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every(
        (key, index) => key === rightKeys[index] && jsonEqual(left[key], right[key]),
      )
    )
  }
  return false
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function valueAt(value: Record<string, unknown>, key: string): MergeValue {
  // biome-ignore lint/suspicious/noPrototypeBuiltins: Object.hasOwn is not available in the current TypeScript lib target.
  return Object.prototype.hasOwnProperty.call(value, key) ? value[key] : MISSING
}

function childPath(parent: string, key: string): string {
  const escaped = key.replace(/~/g, '~0').replace(/\//g, '~1')
  return `${parent}/${escaped}`
}
