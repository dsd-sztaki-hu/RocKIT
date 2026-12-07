import { planRoCrateStructuralRepair } from '../src/common/ro-crate-repair-plan'

const validCrate = () => ({
  '@context': 'https://w3id.org/ro/crate/1.1/context',
  '@graph': [
    {
      '@id': 'ro-crate-metadata.json', '@type': 'CreativeWork',
      about: { '@id': './' }, conformsTo: { '@id': 'https://w3id.org/ro/crate/1.1' },
    },
    { '@id': './', '@type': 'Dataset', name: 'Example' },
  ] as Array<Record<string, any>>,
})

describe('RO-Crate structural repair planning', () => {
  it('returns no plan for a complete crate', () => {
    expect(planRoCrateStructuralRepair(validCrate())).toEqual([])
  })

  it('proposes the version declared by the descriptor without mutating the graph', () => {
    const crate = validCrate() as Record<string, any>
    delete crate['@context']
    crate['@graph'][0].conformsTo = { '@id': 'https://w3id.org/ro/crate/1.2' }
    const before = JSON.stringify(crate)
    expect(planRoCrateStructuralRepair(crate)).toEqual([expect.objectContaining({
      kind: 'add-context', version: '1.2', versionSource: 'metadata-descriptor',
      value: 'https://w3id.org/ro/crate/1.2/context', unresolvedTerms: [],
    })])
    expect(JSON.stringify(crate)).toBe(before)
  })

  it('recovers the declared 1.3 version without upgrading an existing crate', () => {
    const crate = validCrate() as Record<string, any>
    delete crate['@context']
    crate['@graph'][0].conformsTo = { '@id': 'https://w3id.org/ro/crate/1.3' }
    const before = JSON.stringify(crate)
    expect(planRoCrateStructuralRepair(crate)).toEqual([expect.objectContaining({
      kind: 'add-context', version: '1.3', versionSource: 'metadata-descriptor',
      value: 'https://w3id.org/ro/crate/1.3/context', unresolvedTerms: [],
    })])
    expect(JSON.stringify(crate)).toBe(before)
  })

  it('includes known RocKIT mappings and flags unknown terms', () => {
    const crate = validCrate() as Record<string, any>
    delete crate['@context']
    crate['@graph'][1].directoryLabel = 'data'
    crate['@graph'][1].customMetric = 3
    const plan = planRoCrateStructuralRepair(crate)[0]
    expect(plan).toMatchObject({
      kind: 'add-context',
      value: [
        'https://w3id.org/ro/crate/1.1/context',
        { directoryLabel: 'https://dataverse.org/schema/file/directoryLabel' },
      ],
      unresolvedTerms: ['customMetric'],
    })
  })

  it('proposes a descriptor for the unique root and keeps graph entries untouched', () => {
    const crate = validCrate()
    crate['@graph'].shift()
    const before = JSON.stringify(crate)
    expect(planRoCrateStructuralRepair(crate)).toEqual([expect.objectContaining({
      kind: 'add-descriptor', version: '1.1', versionSource: 'context',
      value: {
        '@id': 'ro-crate-metadata.json', '@type': 'CreativeWork', name: 'ro-crate-metadata.json',
        about: { '@id': './' }, conformsTo: { '@id': 'https://w3id.org/ro/crate/1.1' },
      },
    })])
    expect(JSON.stringify(crate)).toBe(before)
  })

  it('requires review for an ambiguous root or unsupported version', () => {
    const crate = validCrate()
    crate['@graph'].shift()
    crate['@graph'].push({ '@id': './', '@type': 'Dataset' })
    expect(planRoCrateStructuralRepair(crate)).toEqual([expect.objectContaining({
      kind: 'manual-review', issue: 'missing-descriptor',
    })])

    const noDataset = { '@context': crate['@context'], '@graph': [{ '@id': './', '@type': 'File' }] }
    expect(planRoCrateStructuralRepair(noDataset)).toEqual([expect.objectContaining({
      kind: 'manual-review', issue: 'missing-descriptor',
    })])

    const unsupported = validCrate() as Record<string, any>
    delete unsupported['@context']
    unsupported['@graph'][0].conformsTo = { '@id': 'https://w3id.org/ro/crate/1.0' }
    expect(planRoCrateStructuralRepair(unsupported)).toEqual([expect.objectContaining({
      kind: 'manual-review', issue: 'missing-context',
    })])
  })

  it('does not propose a targeted repair when the graph is missing', () => {
    const crate = { '@context': 'https://w3id.org/ro/crate/1.1/context' }
    expect(planRoCrateStructuralRepair(crate)).toEqual([expect.objectContaining({
      kind: 'manual-review', issue: 'missing-graph',
    })])
  })

  it('marks the RocKIT default as an assumption when both context and descriptor are absent', () => {
    const crate = { '@graph': [{ '@id': './', '@type': 'Dataset', name: 'Example' }] }
    expect(planRoCrateStructuralRepair(crate)).toEqual([
      expect.objectContaining({ kind: 'add-context', versionSource: 'rockit-default' }),
      expect.objectContaining({ kind: 'add-descriptor', versionSource: 'rockit-default' }),
    ])
  })
})
