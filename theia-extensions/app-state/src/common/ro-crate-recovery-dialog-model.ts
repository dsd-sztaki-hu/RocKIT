// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import type { RoCrateRepairPlan } from './ro-crate-repair-plan'

export type RoCrateRecoveryChoice = 'apply-repair' | 'open-json' | 'regenerate' | 'close'

export interface RoCrateRecoveryDialogModel {
    canApply: boolean
    canRegenerate: boolean
    proposedChanges: Array<{ target: string; value: unknown }>
    warnings: string[]
    manualReasons: string[]
}

/** Keeps button availability and the preview in sync with the repair assessment. */
export function buildRoCrateRecoveryDialogModel(plans: RoCrateRepairPlan[]): RoCrateRecoveryDialogModel {
    const proposedChanges: RoCrateRecoveryDialogModel['proposedChanges'] = []
    const warnings = new Set<string>()
    const manualReasons: string[] = []
    let needsManualReview = false

    for (const plan of plans) {
        if (plan.kind === 'manual-review') {
            manualReasons.push(plan.reason)
            needsManualReview = true
            continue
        }
        proposedChanges.push({
            target: plan.kind === 'add-context' ? '@context' : '@graph (new metadata descriptor)',
            value: plan.value,
        })
        plan.warnings.forEach((warning) => warnings.add(warning))
        if ((plan.kind === 'add-context' && plan.unresolvedTerms.length > 0) || plan.version === '1.2') {
            needsManualReview = true
        }
        if (plan.kind === 'add-context') {
            plan.unresolvedTerms.forEach((term) => warnings.add(`Unresolved term: ${term}`))
        }
    }

    return {
        canApply: proposedChanges.length > 0 && !needsManualReview,
        canRegenerate: plans.length > 0,
        proposedChanges,
        warnings: [...warnings],
        manualReasons,
    }
}
