// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

export interface RoCratePathIndex {
  files: Set<string>
  directories: Set<string>
}

export function hasRoCrateEntityPath(
  index: RoCratePathIndex,
  relativePath: string,
  isDirectory = false,
): boolean {
  const normalized = normalizeRoCrateRelativePath(relativePath).toLowerCase()
  if (!normalized) {
    return false
  }
  return (isDirectory ? index.directories : index.files).has(normalized)
}

export function buildRoCrateEntityPathIndex(
  crate: Record<string, any> | undefined,
): RoCratePathIndex {
  const files = new Set<string>()
  const directories = new Set<string>()
  const graph = Array.isArray(crate?.['@graph']) ? crate['@graph'] : []

  for (const entry of graph) {
    if (!entry || typeof entry !== 'object') {
      continue
    }

    const rawType = entry['@type']
    const types: string[] = Array.isArray(rawType)
      ? rawType.filter((type): type is string => typeof type === 'string')
      : typeof rawType === 'string'
        ? [rawType]
        : []

    if (!types.some((type) => type === 'File' || type === 'Dataset')) {
      continue
    }

    const rawId = typeof entry['@id'] === 'string' ? entry['@id'].trim() : ''
    const derived = deriveRelativePathFromEntityId(rawId)
    if (!derived || !derived.path) {
      // Remote and otherwise unsupported IDs do not describe workspace files, but they
      // must not prevent local entities from enabling orphan highlighting.
      continue
    }

    if (derived.isDirectory) {
      directories.add(derived.path.toLowerCase())
    } else {
      files.add(derived.path.toLowerCase())
    }
  }

  return { files, directories }
}

function deriveRelativePathFromEntityId(
  id: string,
): { path: string; isDirectory: boolean } | undefined {
  let candidate = id.trim()
  if (!candidate || /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    return undefined
  }

  const isDirectory = candidate.endsWith('/')
  if (candidate.startsWith('./')) {
    candidate = candidate.slice(2)
  }

  const path = normalizeRoCrateRelativePath(candidate)
  return path || isDirectory ? { path, isDirectory } : undefined
}

export function normalizeRoCrateRelativePath(path: string): string {
  let normalized = path.replace(/\\/g, '/').trim()
  while (normalized.startsWith('/')) {
    normalized = normalized.slice(1)
  }
  normalized = normalized.replace(/\/{2,}/g, '/')
  while (normalized.endsWith('/') && normalized.length > 1) {
    normalized = normalized.slice(0, -1)
  }
  return normalized
}
