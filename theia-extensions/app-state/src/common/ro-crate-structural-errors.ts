// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

export type RoCrateStructuralErrorCode =
    | 'missing-context'
    | 'missing-graph'
    | 'missing-descriptor'

export interface RoCrateStructuralError {
    code: RoCrateStructuralErrorCode
    message: string
}

/** Inspect the raw metadata without changing it or proposing a repair. */
export function detectRoCrateStructuralErrors(crate: unknown): RoCrateStructuralError[] {
    if (!crate || typeof crate !== 'object' || Array.isArray(crate)) {
        return [{ code: 'missing-graph', message: "The crate file does not have '@graph' or it's not an array." }]
    }

    const metadata = crate as Record<string, unknown>
    const errors: RoCrateStructuralError[] = []
    if (!metadata['@context']) {
        errors.push({ code: 'missing-context', message: "The crate file does not have a '@context'." })
    }

    const graph = metadata['@graph']
    if (!Array.isArray(graph)) {
        errors.push({ code: 'missing-graph', message: "The crate file does not have '@graph' or it's not an array." })
        return errors
    }

    const hasDescriptor = graph.some((entry) => {
        const id = entry && typeof entry === 'object' ? (entry as Record<string, unknown>)['@id'] : undefined
        return id === 'ro-crate-metadata.json' || id === './ro-crate-metadata.json' || id === 'file://./ro-crate-metadata.json'
    })
    if (!hasDescriptor) {
        errors.push({ code: 'missing-descriptor', message: 'This crate is invalid. A root descriptor can not been identified.' })
    }
    return errors
}
