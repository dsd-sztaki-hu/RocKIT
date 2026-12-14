// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import 'reflect-metadata'

jest.mock('@theia/core/lib/browser/dialogs', () => ({ ConfirmDialog: class {} }))
jest.mock('@theia/core/lib/browser/dialogs/react-dialog', () => ({ ReactDialog: class {} }))
jest.mock('@theia/workspace/lib/browser', () => ({
  WorkspaceCommands: { CLOSE: { id: 'workspace.close' } },
}))
jest.mock('rockit-common/lib/browser', () => ({
  createDefaultRoCrateWorkspace: jest.fn(),
  RoCrateHtmlGenerator: class {},
  writeRoCrateFiles: jest.fn(),
}))
jest.mock('../src/browser/state/ro-crate-dialog.css', () => ({}))

import URI from '@theia/core/lib/common/uri'
import { createDefaultRoCrateWorkspace, writeRoCrateFiles } from 'rockit-common/lib/browser'
import { ROCrateDialog } from '../src/browser/state/ro-crate-dialog'

describe('ROCrateDialog regeneration write guard', () => {
  const root = new URI('file:///Dataset')
  const crate = { '@graph': [{ '@id': './', '@type': 'Dataset' }] }

  const createDialog = (beforeWrite: () => Promise<void>) => {
    const dialog = Object.create(ROCrateDialog.prototype)
    Object.assign(dialog, {
      workspaceService: { tryGetRoots: () => [{ resource: root }] },
      fileService: {},
      roCrateHtmlGenerator: {},
      generationOptions: { beforeWrite },
      createWorkspaceAdapter: jest.fn(() => ({})),
      deleteStaleApprovalFiles: jest.fn(),
    })
    return dialog
  }

  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(createDefaultRoCrateWorkspace).mockResolvedValue({ crate } as any)
    jest.mocked(writeRoCrateFiles).mockResolvedValue({ previewLimited: false })
  })

  it('awaits the final metadata check before writing generated files', async () => {
    let checked = false
    const guard = jest.fn(async () => {
      await Promise.resolve()
      checked = true
    })
    jest.mocked(writeRoCrateFiles).mockImplementation(async () => {
      expect(checked).toBe(true)
      return { previewLimited: false }
    })

    await createDialog(guard).createDefaultCrate()

    expect(guard).toHaveBeenCalledTimes(1)
    expect(writeRoCrateFiles).toHaveBeenCalledWith({}, root, crate, {})
  })

  it('does not overwrite metadata when the final check detects a change', async () => {
    const changed = new Error('Metadata changed during generation')
    const dialog = createDialog(jest.fn().mockRejectedValue(changed))

    await expect(dialog.createDefaultCrate()).rejects.toBe(changed)

    expect(writeRoCrateFiles).not.toHaveBeenCalled()
  })
})
