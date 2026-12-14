// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { detectRoCrateStructuralErrors } from './ro-crate-structural-errors'
import { buildRoCrateRecoveryDialogModel } from './ro-crate-recovery-dialog-model'
import type { RoCrateRepairPlan } from './ro-crate-repair-plan'

/** Apply a reviewed proposal to a fresh JSON clone. The source object is never changed. */
export function applyRoCrateRepairPlan(
    crate: Record<string, unknown>,
    plans: RoCrateRepairPlan[],
): Record<string, unknown> {
    if (!buildRoCrateRecoveryDialogModel(plans).canApply) {
        throw new Error('The proposed RO-Crate repair requires manual review.')
    }

    const repaired = JSON.parse(JSON.stringify(crate)) as Record<string, unknown>
    for (const plan of plans) {
        if (plan.kind === 'add-context') {
            if (repaired['@context']) throw new Error('The RO-Crate context has already changed.')
            repaired['@context'] = plan.value
        } else if (plan.kind === 'add-descriptor') {
            if (!Array.isArray(repaired['@graph'])) throw new Error('The RO-Crate graph is unavailable.')
            if (!detectRoCrateStructuralErrors(repaired).some((issue) => issue.code === 'missing-descriptor')) {
                throw new Error('The metadata descriptor has already changed.')
            }
            const descriptor = JSON.parse(JSON.stringify(plan.value)) as Record<string, unknown>
            repaired['@graph'].push(descriptor)
        }
    }

    if (detectRoCrateStructuralErrors(repaired).length > 0) {
        throw new Error('The proposed repair does not resolve all structural errors.')
    }
    return repaired
}
