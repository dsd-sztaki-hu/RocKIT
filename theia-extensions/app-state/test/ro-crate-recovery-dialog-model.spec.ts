import { buildRoCrateRecoveryDialogModel } from '../src/common/ro-crate-recovery-dialog-model'
import type { RoCrateRepairPlan } from '../src/common/ro-crate-repair-plan'

describe('structural recovery dialog model', () => {
  it('offers an exact preview and consent for a safe context repair', () => {
    const plans: RoCrateRepairPlan[] = [{
      kind: 'add-context', version: '1.1', versionSource: 'metadata-descriptor',
      value: 'https://w3id.org/ro/crate/1.1/context', unresolvedTerms: [], warnings: [],
    }]
    expect(buildRoCrateRecoveryDialogModel(plans)).toMatchObject({
      canApply: true,
      canRegenerate: true,
      proposedChanges: [{ target: '@context', value: 'https://w3id.org/ro/crate/1.1/context' }],
    })
  })

  it('withholds automatic application when custom terms are unresolved', () => {
    const plans: RoCrateRepairPlan[] = [{
      kind: 'add-context', version: '1.1', versionSource: 'metadata-descriptor',
      value: 'https://w3id.org/ro/crate/1.1/context',
      unresolvedTerms: ['customMetric'], warnings: ['Mapping unknown'],
    }]
    expect(buildRoCrateRecoveryDialogModel(plans)).toMatchObject({
      canApply: false,
      warnings: expect.arrayContaining(['Mapping unknown', 'Unresolved term: customMetric']),
    })
  })

  it('withholds automatic application for 1.2 until Recrate compatibility is reviewed', () => {
    const plans: RoCrateRepairPlan[] = [{
      kind: 'add-context', version: '1.2', versionSource: 'metadata-descriptor',
      value: 'https://w3id.org/ro/crate/1.2/context', unresolvedTerms: [], warnings: [],
    }]
    expect(buildRoCrateRecoveryDialogModel(plans).canApply).toBe(false)
  })

  it('shows why a missing graph has no targeted repair', () => {
    const plans: RoCrateRepairPlan[] = [{
      kind: 'manual-review', issue: 'missing-graph', reason: 'Graph unavailable',
    }]
    expect(buildRoCrateRecoveryDialogModel(plans)).toMatchObject({
      canApply: false,
      canRegenerate: true,
      proposedChanges: [],
      manualReasons: ['Graph unavailable'],
    })
  })
})
