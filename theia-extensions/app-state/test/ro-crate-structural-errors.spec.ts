import { detectRoCrateStructuralErrors } from '../src/common/ro-crate-structural-errors'

const validCrate = () => ({
  '@context': 'https://w3id.org/ro/crate/1.1/context',
  '@graph': [
    { '@id': 'ro-crate-metadata.json', '@type': 'CreativeWork', about: { '@id': './' } },
    { '@id': './', '@type': 'Dataset', name: 'Example' },
  ],
})

describe('RO-Crate structural detection', () => {
  it('accepts a structurally complete crate', () => {
    expect(detectRoCrateStructuralErrors(validCrate())).toEqual([])
  })

  it('reports a missing context while preserving the input', () => {
    const crate = validCrate() as Record<string, any>
    delete crate['@context']
    const original = JSON.stringify(crate)
    expect(detectRoCrateStructuralErrors(crate).map((error) => error.code)).toEqual(['missing-context'])
    expect(JSON.stringify(crate)).toBe(original)
  })

  it('reports a missing graph', () => {
    const crate = validCrate() as Record<string, any>
    delete crate['@graph']
    expect(detectRoCrateStructuralErrors(crate).map((error) => error.code)).toEqual(['missing-graph'])
  })

  it('reports a missing descriptor without rejecting an intact graph', () => {
    const crate = validCrate()
    crate['@graph'].shift()
    expect(detectRoCrateStructuralErrors(crate).map((error) => error.code)).toEqual(['missing-descriptor'])
  })
})
