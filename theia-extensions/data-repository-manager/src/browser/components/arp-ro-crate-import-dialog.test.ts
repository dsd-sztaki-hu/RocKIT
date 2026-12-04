// Copyright (C) 2026 SZTAKI. SPDX-License-Identifier: Apache-2.0

import 'reflect-metadata'
import { ArpRoCrateImportDialog } from './arp-ro-crate-import-dialog'

describe('Dataset URL input for linking', () => {
  it.each([
    '',
    'hdl:21.15109/ARP/EXAMPLE',
    'doi:10.1234/example',
    'zenodo.org/records/123',
    'file:///dataset',
  ])('keeps invalid repository URLs from being submitted: %s', datasetUrl => {
    const dialog = new ArpRoCrateImportDialog({ requireRepositoryUrl: true }) as any
    dialog.datasetUrl = datasetUrl
    expect(dialog.isValid(undefined)).toBe(false)
    expect(dialog.value).toBeUndefined()
    dialog.dispose()
  })

  it('accepts a full dataset URL', () => {
    const dialog = new ArpRoCrateImportDialog({ requireRepositoryUrl: true }) as any
    dialog.datasetUrl = ' https://zenodo.org/records/123 '
    expect(dialog.value).toEqual({ datasetUrl: 'https://zenodo.org/records/123' })
    dialog.dispose()
  })

  it('still accepts compact handles in repository import dialogs', () => {
    const dialog = new ArpRoCrateImportDialog() as any
    dialog.datasetUrl = 'hdl:21.15109/ARP/EXAMPLE'
    expect(dialog.value).toEqual({ datasetUrl: 'hdl:21.15109/ARP/EXAMPLE' })
    dialog.dispose()
  })
})
