// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { RemoteChangesReviewService } from '../src/browser/remote-changes-review-service'

const provider = {
  providerId: 'google-drive',
  providerLabel: 'Google Drive',
}

const preview = {
  status: 'merged' as const,
  metadataJson: '{"@graph":[]}',
  revision: 'metadata-id:version:2',
  localChangeCount: 1,
  remoteChangeCount: 1,
  changes: [
    {
      path: '/@graph[@id="./"]/description',
      entityId: './',
      entityLabel: 'Dataset',
      property: 'description',
      kind: 'modified' as const,
      source: 'remote' as const,
      baseValue: 'Old',
      remoteValue: 'New',
      resultValue: 'New',
    },
  ],
}
const localContent = new TextEncoder().encode('{"@graph":[]}')
const baseContent = new TextEncoder().encode('{"@graph":[]}')

const conflictPreview = {
  status: 'conflict' as const,
  revision: 'metadata-id:version:2',
  localChangeCount: 1,
  remoteChangeCount: 1,
  conflict: {
    name: 'ro-crate-metadata.json',
    conflictingPaths: ['/@graph[@id="./"]/name'],
  },
  changes: [
    {
      path: '/@graph[@id="./"]/name',
      entityId: './',
      property: 'name',
      kind: 'modified' as const,
      source: 'conflict' as const,
      baseValue: 'Original',
      localValue: 'Local name',
      remoteValue: 'Drive name',
    },
  ],
}

function createService() {
  const service = new RemoteChangesReviewService() as any
  const calls: string[] = []
  service.changesView = {
    open: jest.fn(async () => {
      calls.push('open')
    }),
    close: jest.fn(async () => {
      calls.push('close')
    }),
  }
  service.mergeService = {
    preview: jest.fn(async () => preview),
  }
  service.remoteReloadService = {
    previewMerge: jest.fn(async () => {
      calls.push('apply')
    }),
    reload: jest.fn(async () => {
      calls.push('reload')
    }),
  }
  service.appStateService = { roCrate: { '@graph': [] } }
  service.messageService = {
    info: jest.fn(async () => undefined),
  }
  service.revisionService = {
    acceptReviewed: jest.fn(async () => {
      calls.push('revision')
    }),
  }
  return { calls, service }
}

describe('RemoteChangesReviewService', () => {
  test('opens a review without modifying the editor or accepting the revision', async () => {
    const { calls, service } = createService()
    await service.showReview({
      ...provider,
      workspaceUri: 'gdrive://drive/root/Dataset',
      metadataUri: 'gdrive://drive/root/Dataset/ro-crate-metadata.json',
      preview,
      expectedCrate: { '@graph': [] },
      localContent,
      baseContent,
    })

    expect(calls).toEqual(['open'])
    expect(service.current).toMatchObject({
      providerId: 'google-drive',
      providerLabel: 'Google Drive',
      phase: 'ready',
    })
  })

  test('accepts the reviewed provider revision after applying it to the editor', async () => {
    const { calls, service } = createService()
    await service.showReview({
      ...provider,
      workspaceUri: 'gdrive://drive/root/Dataset',
      metadataUri: 'gdrive://drive/root/Dataset/ro-crate-metadata.json',
      preview,
      expectedCrate: { '@graph': [] },
      localContent,
      baseContent,
      remoteIdentity: {
        providerId: 'google-drive',
        rootId: 'root',
        fileId: 'metadata-id',
        revision: 'plugin-revision-2',
        path: '/ro-crate-metadata.json',
      },
    })
    await service.apply()

    expect(calls).toEqual(['open', 'apply', 'revision'])
    const revisionCall = service.revisionService.acceptReviewed.mock.calls[0]
    expect(revisionCall[0].toString()).toBe(
      'gdrive://drive/root/Dataset/ro-crate-metadata.json',
    )
    expect(revisionCall[1]).toBe('plugin-revision-2')
    expect(service.current.phase).toBe('applied')
  })

  test('revokes Save authorization when the editor changed during review', async () => {
    const { calls, service } = createService()
    service.remoteReloadService.previewMerge.mockRejectedValue(
      new Error('The open crate changed during review.'),
    )
    await service.showReview({
      ...provider,
      workspaceUri: 'gdrive://drive/root/Dataset',
      metadataUri: 'gdrive://drive/root/Dataset/ro-crate-metadata.json',
      preview,
      expectedCrate: { '@graph': [] },
      localContent,
      baseContent,
    })
    await service.apply()

    expect(calls).toEqual(['open'])
    expect(service.current.phase).toBe('error')
    expect(service.current.error).toContain('open crate changed')
  })

  test('hides a review without discarding its pending state', async () => {
    const { calls, service } = createService()
    await service.showReview({
      ...provider,
      workspaceUri: 'gdrive://drive/root/Dataset',
      metadataUri: 'gdrive://drive/root/Dataset/ro-crate-metadata.json',
      preview,
      expectedCrate: { '@graph': [] },
      localContent,
      baseContent,
    })
    await service.hide()

    expect(calls).toEqual(['open', 'close'])
    expect(service.current.phase).toBe('ready')
  })

  test('reopens a pending review', async () => {
    const { calls, service } = createService()
    await service.showReview({
      ...provider,
      workspaceUri: 'gdrive://drive/root/Dataset',
      metadataUri: 'gdrive://drive/root/Dataset/ro-crate-metadata.json',
      preview,
      expectedCrate: { '@graph': [] },
      localContent,
      baseContent,
    })
    await service.hide()
    await service.reopen()

    expect(calls).toEqual(['open', 'close', 'open'])
  })

  test('discards local edits before closing the pending review', async () => {
    const { calls, service } = createService()
    await service.showReview({
      ...provider,
      workspaceUri: 'gdrive://drive/root/Dataset',
      metadataUri: 'gdrive://drive/root/Dataset/ro-crate-metadata.json',
      preview,
      expectedCrate: { '@graph': [] },
      localContent,
      baseContent,
    })
    await service.reload()

    expect(calls).toEqual(['open', 'reload'])
    expect(service.current).toBeUndefined()
  })

  test('requires and applies a per-field conflict choice', async () => {
    const { calls, service } = createService()
    service.mergeService.preview.mockResolvedValue(preview)
    await service.showReview({
      ...provider,
      workspaceUri: 'gdrive://drive/root/Dataset',
      metadataUri: 'gdrive://drive/root/Dataset/ro-crate-metadata.json',
      preview: conflictPreview,
      expectedCrate: { '@graph': [] },
      localContent,
      baseContent,
    })

    await service.apply()
    expect(service.current.phase).toBe('error')
    expect(service.mergeService.preview).not.toHaveBeenCalled()

    service.request.phase = 'ready'
    service.choose('/@graph[@id="./"]/name', 'remote')
    await service.apply()

    expect(service.mergeService.preview.mock.calls[0][0].toString()).toBe(
      'gdrive://drive/root/Dataset/ro-crate-metadata.json',
    )
    expect(service.mergeService.preview).toHaveBeenCalledWith(
      expect.anything(),
      localContent,
      baseContent,
      { '/@graph[@id="./"]/name': { source: 'remote' } },
    )
    expect(calls).toEqual(['open', 'apply'])
    expect(service.current.phase).toBe('applied')
  })

  test('supports bulk and custom conflict decisions', async () => {
    const { service } = createService()
    await service.showReview({
      ...provider,
      workspaceUri: 'gdrive://drive/root/Dataset',
      metadataUri: 'gdrive://drive/root/Dataset/ro-crate-metadata.json',
      preview: conflictPreview,
      expectedCrate: { '@graph': [] },
      localContent,
      baseContent,
    })

    service.chooseAll('local')
    expect(service.current.resolutions).toEqual({
      '/@graph[@id="./"]/name': { source: 'local' },
    })
    service.chooseCustom('/@graph[@id="./"]/name', 'Reviewed name')
    expect(service.current.resolutions).toEqual({
      '/@graph[@id="./"]/name': {
        source: 'custom',
        value: 'Reviewed name',
      },
    })
  })

  test('preserves only decisions compatible with a newer Drive revision', async () => {
    const { service } = createService()
    const options = {
      ...provider,
      workspaceUri: 'gdrive://drive/root/Dataset',
      metadataUri: 'gdrive://drive/root/Dataset/ro-crate-metadata.json',
      preview: conflictPreview,
      expectedCrate: { '@graph': [] },
      localContent,
      baseContent,
    }
    await service.showReview(options)
    service.choose('/@graph[@id="./"]/name', 'remote')

    await service.showReview({
      ...options,
      preview: { ...conflictPreview, revision: 'metadata-id:version:3' },
    })
    expect(service.current.resolutions).toEqual({
      '/@graph[@id="./"]/name': { source: 'remote' },
    })
    expect(service.current.preservedResolutionCount).toBe(1)

    await service.showReview({
      ...options,
      preview: {
        ...conflictPreview,
        revision: 'metadata-id:version:4',
        changes: conflictPreview.changes.map((change) => ({
          ...change,
          remoteValue: 'A newer Drive name',
        })),
      },
    })
    expect(service.current.resolutions).toEqual({})
    expect(service.current.preservedResolutionCount).toBe(0)
  })

  test('does not carry conflict decisions across providers', async () => {
    const { service } = createService()
    const options = {
      ...provider,
      workspaceUri: 'gdrive://drive/root/Dataset',
      metadataUri: 'gdrive://drive/root/Dataset/ro-crate-metadata.json',
      preview: conflictPreview,
      expectedCrate: { '@graph': [] },
      localContent,
      baseContent,
    }
    await service.showReview(options)
    service.choose('/@graph[@id="./"]/name', 'remote')

    await service.showReview({
      ...options,
      providerId: 'another-provider',
      providerLabel: 'Another Provider',
    })

    expect(service.current.resolutions).toEqual({})
    expect(service.current.preservedResolutionCount).toBe(0)
  })

  test('blocks a structurally invalid resolved RO-Crate before authorization', async () => {
    const { calls, service } = createService()
    await service.showReview({
      ...provider,
      workspaceUri: 'gdrive://drive/root/Dataset',
      metadataUri: 'gdrive://drive/root/Dataset/ro-crate-metadata.json',
      preview: {
        ...preview,
        metadataJson: '{"@graph":[{}]}',
      },
      expectedCrate: { '@graph': [] },
      localContent,
      baseContent,
    })

    await service.apply()

    expect(calls).toEqual(['open'])
    expect(service.current.phase).toBe('error')
    expect(service.current.error).toContain('@id')
  })
})
