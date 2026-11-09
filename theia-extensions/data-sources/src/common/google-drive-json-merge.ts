// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

export type GoogleDriveJsonMergeResult =
  | {
      status: 'merged'
      value: unknown
      localChangeCount: number
      remoteChangeCount: number
    }
  | { status: 'conflict'; conflictingPaths: string[] }

const MISSING = Symbol('missing JSON value')
type MergeValue = unknown | typeof MISSING

interface MergeContext {
  readonly conflictingPaths: Set<string>
}

/**
 * Performs a three-way JSON merge. Objects are merged property-by-property and
 * arrays of JSON-LD objects are merged by stable `@id`. Other arrays are kept
 * deliberately conservative because their item order can carry meaning.
 */
export function mergeGoogleDriveJson(
  base: unknown,
  local: unknown,
  remote: unknown,
): GoogleDriveJsonMergeResult {
  const context: MergeContext = { conflictingPaths: new Set<string>() }
  const value = mergeValue(base, local, remote, '', context)
  if (context.conflictingPaths.size > 0 || value === MISSING) {
    return {
      status: 'conflict',
      conflictingPaths: [...context.conflictingPaths].sort(),
    }
  }
  return {
    status: 'merged',
    value,
    localChangeCount: countChangedLeaves(base, local),
    remoteChangeCount: countChangedLeaves(base, remote),
  }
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

  context.conflictingPaths.add(path || '/')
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
    ...[...remoteById.keys()].filter(
      (id) => !baseById.has(id) && !localById.has(id),
    ),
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
    values.every(
      (value) => isRecord(value) && typeof value['@id'] === 'string',
    ) &&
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
      (count, key) =>
        count + countChangedLeaves(valueAt(base, key), valueAt(value, key)),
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
        (key, index) =>
          key === rightKeys[index] && jsonEqual(left[key], right[key]),
      )
    )
  }
  return false
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function valueAt(
  value: Record<string, unknown>,
  key: string,
): MergeValue {
  return Object.prototype.hasOwnProperty.call(value, key) ? value[key] : MISSING
}

function childPath(parent: string, key: string): string {
  const escaped = key.replace(/~/g, '~0').replace(/\//g, '~1')
  return `${parent}/${escaped}`
}
