// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { KNOWN_CONTEXTS } from 'rocrate-context-core'
import { detectRoCrateStructuralErrors } from './ro-crate-structural-errors'

type Version = '1.1' | '1.2' | '1.3'
type VersionSource = 'metadata-descriptor' | 'context' | 'rockit-default'

export interface ContextRepairProposal {
    kind: 'add-context'
    version: Version
    versionSource: VersionSource
    value: string | Array<string | Record<string, string>>
    unresolvedTerms: string[]
    warnings: string[]
}

export interface DescriptorRepairProposal {
    kind: 'add-descriptor'
    version: Version
    versionSource: VersionSource
    value: Record<string, unknown>
    warnings: string[]
}

export interface ManualRepairAssessment {
    kind: 'manual-review'
    issue: 'missing-context' | 'missing-graph' | 'missing-descriptor'
    reason: string
}

export type RoCrateRepairPlan = ContextRepairProposal | DescriptorRepairProposal | ManualRepairAssessment

const CONTEXT_BASE = 'https://w3id.org/ro/crate/'
const ROCKIT_TERMS: Record<string, string> = {
    directoryLabel: 'https://dataverse.org/schema/file/directoryLabel',
    hash: 'https://dataverse.org/schema/file/hash',
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : undefined
}

function isDescriptor(value: unknown): boolean {
    const id = asRecord(value)?.['@id']
    return id === 'ro-crate-metadata.json' || id === './ro-crate-metadata.json' ||
        id === 'file://./ro-crate-metadata.json'
}

function versionFromUrl(value: unknown): Version | undefined {
    if (typeof value !== 'string') return undefined
    const match = /^https:\/\/w3id\.org\/ro\/crate\/(1\.[123])(?:\/context)?\/?$/.exec(value)
    return match?.[1] as Version | undefined
}

function contextVersion(value: unknown): Version | undefined {
    const entries = Array.isArray(value) ? value : [value]
    for (const entry of entries) {
        const version = versionFromUrl(entry)
        if (version) return version
    }
    return undefined
}

function descriptorVersion(descriptor: Record<string, unknown> | undefined): Version | undefined {
    const raw = descriptor?.conformsTo
    const entries = Array.isArray(raw) ? raw : [raw]
    for (const entry of entries) {
        const version = versionFromUrl(typeof entry === 'string' ? entry : asRecord(entry)?.['@id'])
        if (version) return version
    }
    return undefined
}

function hasUnsupportedRoCrateVersion(value: unknown): boolean {
    const entries = Array.isArray(value) ? value : [value]
    return entries.some((entry) => {
        const id = typeof entry === 'string' ? entry : asRecord(entry)?.['@id']
        return typeof id === 'string' && /^https:\/\/w3id\.org\/ro\/crate\/[^/]+(?:\/context)?\/?$/.test(id) &&
            !versionFromUrl(id)
    })
}

function findTerms(graph: unknown[]): Set<string> {
    const terms = new Set<string>()
    const visit = (value: unknown): void => {
        if (Array.isArray(value)) {
            value.forEach(visit)
            return
        }
        const record = asRecord(value)
        if (!record) return
        for (const [key, child] of Object.entries(record)) {
            if (key === '@type') {
                const types = Array.isArray(child) ? child : [child]
                for (const type of types) {
                    if (typeof type === 'string') terms.add(type)
                }
            } else if (!key.startsWith('@')) {
                terms.add(key)
            }
            visit(child)
        }
    }
    visit(graph)
    return terms
}

function isAbsoluteIri(term: string): boolean {
    return /^https?:\/\//.test(term) || /^urn:/.test(term)
}

/** Build suggestions only. This function never changes the crate or writes files. */
export function planRoCrateStructuralRepair(crate: unknown): RoCrateRepairPlan[] {
    const errors = detectRoCrateStructuralErrors(crate)
    if (errors.length === 0) return []
    const metadata = asRecord(crate)
    const graph = Array.isArray(metadata?.['@graph']) ? metadata['@graph'] : undefined
    if (!graph) {
        return [{
            kind: 'manual-review', issue: 'missing-graph',
            reason: 'The graph is unavailable; a context or descriptor cannot restore its entities.',
        }]
    }

    const descriptor = asRecord(graph.find(isDescriptor))
    const plans: RoCrateRepairPlan[] = []
    if (errors.some((error) => error.code === 'missing-context')) {
        if (hasUnsupportedRoCrateVersion(descriptor?.conformsTo)) {
            plans.push({
                kind: 'manual-review', issue: 'missing-context',
                reason: 'The metadata descriptor names an RO-Crate version RocKIT cannot reconstruct.',
            })
        } else {
            const declaredVersion = descriptorVersion(descriptor)
            const version = declaredVersion ?? '1.1'
            const known = KNOWN_CONTEXTS.find((entry) => entry['@id'] === `${CONTEXT_BASE}${version}/context`)
            if (!known) {
                plans.push({
                    kind: 'manual-review', issue: 'missing-context',
                    reason: `RocKIT has no bundled context for RO-Crate ${version}.`,
                })
            } else {
                const terms = findTerms(graph)
                const customMappings = Object.fromEntries(
                    Object.entries(ROCKIT_TERMS).filter(([term]) => terms.has(term)),
                )
                const unresolvedTerms = [...terms]
                    .filter((term) => !isAbsoluteIri(term) && !(term in known.context) && !(term in customMappings))
                    .sort()
                const warnings = [
                    ...(!declaredVersion ? ['No supported version was declared; RO-Crate 1.1 is RocKIT’s default.'] : []),
                    ...(version === '1.2' ? ['Recrate currently bundles a 1.2 draft context; verify support for the released 1.2 context before applying.'] : []),
                    ...(unresolvedTerms.length ? ['Some terms may depend on custom context mappings that cannot be recovered from the graph.'] : []),
                ]
                plans.push({
                    kind: 'add-context', version,
                    versionSource: declaredVersion ? 'metadata-descriptor' : 'rockit-default',
                    value: Object.keys(customMappings).length
                        ? [`${CONTEXT_BASE}${version}/context`, customMappings]
                        : `${CONTEXT_BASE}${version}/context`,
                    unresolvedTerms, warnings,
                })
            }
        }
    }

    if (errors.some((error) => error.code === 'missing-descriptor')) {
        const roots = graph.filter((entry) => {
            const record = asRecord(entry)
            const id = record?.['@id']
            const types = Array.isArray(record?.['@type']) ? record['@type'] : [record?.['@type']]
            return (id === './' || id === '.') && types.some((type) =>
                type === 'Dataset' || type === 'https://schema.org/Dataset' || type === 'http://schema.org/Dataset')
        })
        if (roots.length !== 1) {
            plans.push({
                kind: 'manual-review', issue: 'missing-descriptor',
                reason: 'The root dataset cannot be identified unambiguously.',
            })
        } else if (hasUnsupportedRoCrateVersion(metadata?.['@context'])) {
            plans.push({
                kind: 'manual-review', issue: 'missing-descriptor',
                reason: 'The context names an RO-Crate version RocKIT cannot use for a new descriptor.',
            })
        } else {
            const declaredVersion = contextVersion(metadata?.['@context'])
            const version = declaredVersion ?? '1.1'
            const rootId = asRecord(roots[0])?.['@id'] as string
            plans.push({
                kind: 'add-descriptor', version,
                versionSource: declaredVersion ? 'context' : 'rockit-default',
                value: {
                    '@id': 'ro-crate-metadata.json',
                    '@type': 'CreativeWork',
                    name: 'ro-crate-metadata.json',
                    about: { '@id': rootId },
                    conformsTo: { '@id': `${CONTEXT_BASE}${version}` },
                },
                warnings: [
                    ...(!declaredVersion ? ['No supported version was declared; RO-Crate 1.1 is RocKIT’s default.'] : []),
                    ...(version === '1.2' ? ['Recrate currently bundles a 1.2 draft context; verify support for the released 1.2 context before applying.'] : []),
                ],
            })
        }
    }
    return plans
}
