import { applyRoCrateRepairPlan } from '../src/common/apply-ro-crate-repair'
import { planRoCrateStructuralRepair } from '../src/common/ro-crate-repair-plan'

describe('applying a structural repair proposal', () => {
  it('adds context to a clone while retaining all graph entities and relationships', () => {
    const crate = {
      '@graph': [
        { '@id': 'ro-crate-metadata.json', '@type': 'CreativeWork', about: { '@id': './' }, conformsTo: { '@id': 'https://w3id.org/ro/crate/1.1' } },
        { '@id': './', '@type': 'Dataset', name: 'Example', hasPart: { '@id': 'data.txt' } },
        { '@id': 'data.txt', '@type': 'File', name: 'Data' },
      ],
    }
    const before = JSON.stringify(crate)
    const repaired = applyRoCrateRepairPlan(crate, planRoCrateStructuralRepair(crate))
    expect(repaired['@context']).toBe('https://w3id.org/ro/crate/1.1/context')
    expect(repaired['@graph']).toEqual(crate['@graph'])
    expect(JSON.stringify(crate)).toBe(before)
  })

  it('adds only the missing descriptor for an unambiguous root', () => {
    const crate = {
      '@context': 'https://w3id.org/ro/crate/1.1/context',
      '@graph': [{ '@id': './', '@type': 'Dataset', name: 'Example' }],
    }
    const repaired = applyRoCrateRepairPlan(crate, planRoCrateStructuralRepair(crate))
    expect((repaired['@graph'] as any[])[0]).toEqual(crate['@graph'][0])
    expect((repaired['@graph'] as any[])[1]).toMatchObject({
      '@id': 'ro-crate-metadata.json', about: { '@id': './' },
    })
    expect(crate['@graph']).toHaveLength(1)
  })

  it('refuses a proposal that still needs manual review', () => {
    const crate = {
      '@graph': [{ '@id': './', '@type': 'Dataset', customMetric: 5 }],
    }
    expect(() => applyRoCrateRepairPlan(crate, planRoCrateStructuralRepair(crate))).toThrow('manual review')
  })
})
