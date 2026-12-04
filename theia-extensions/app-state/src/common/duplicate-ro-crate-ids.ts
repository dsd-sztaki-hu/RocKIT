// Copyright (C) 2026 SZTAKI. SPDX-License-Identifier: Apache-2.0

export interface DuplicateEntityEntry {
  graphIndex: number
  name: string
  type: string
}

export interface DuplicateEntityId {
  id: string
  entries: DuplicateEntityEntry[]
}

export function findDuplicateRoCrateIds(
  crate: Record<string, unknown>,
): DuplicateEntityId[] {
  const entriesById = new Map<string, DuplicateEntityEntry[]>()
  const graph = crate?.['@graph']
  if (!Array.isArray(graph)) return []
  graph.forEach((entity, graphIndex) => {
    const id = entity?.['@id']
    if (typeof id !== 'string' || !id) return
    const entries = entriesById.get(id) ?? []
    entries.push({
      graphIndex,
      name: typeof entity.name === 'string' ? entity.name : '',
      type: Array.isArray(entity['@type'])
        ? entity['@type'].join(', ')
        : String(entity['@type'] ?? ''),
    })
    entriesById.set(id, entries)
  })
  return Array.from(entriesById, ([id, entries]) => ({ id, entries })).filter(
    (group) => group.entries.length > 1,
  )
}
