// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { expect } from 'chai'
import URI from '@theia/core/lib/common/uri'
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom'
const disableJSDOM = enableJSDOM()
import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider'
FrontendApplicationConfigProvider.set({})
import { RoCrateDescriptionOperationsService } from './ro-crate-description-operations-service'

after(() => disableJSDOM())

describe('RoCrateDescriptionOperationsService', () => {
  it('creates missing entities and hasPart links for an included Drive file', async () => {
    const service = new RoCrateDescriptionOperationsService() as any
    const appState = {
      roCrate: {
        '@graph': [
          { '@id': './', '@type': 'Dataset', name: 'Dataset', hasPart: [] },
        ],
      },
    }
    service.appStateService = appState
    service.workspaceService = {
      tryGetRoots: () => [{ resource: new URI('gdrive://drive/root/Dataset') }],
      getWorkspaceRootUri: () => new URI('gdrive://drive/root/Dataset'),
    }
    service.fileService = {
      resolve: async () => ({ isDirectory: false, size: 42 }),
    }
    service.fileSearchService = {}
    service.roCrateIgnoredFilesService = {
      getIgnoredPaths: () => [],
      removeIgnoredPaths: async () => undefined,
      isIgnoredPath: () => false,
    }
    service.roCrateHistoryService = {
      runInTransaction: async (_label: string, operation: () => Promise<unknown>) =>
        operation(),
      applyRoCrateChange: (crate: Record<string, unknown>) => {
        appState.roCrate = crate as any
      },
    }

    const result = await service.includeResources([
      {
        path: 'data/new.csv',
        isDirectory: false,
        uri: new URI('gdrive://drive/root/Dataset/data/new.csv'),
      },
    ])

    expect(result).to.deep.equal({
      updatedIgnoredRules: false,
      addedDescriptionCount: 2,
      updatedMetadata: true,
    })
    const graph = appState.roCrate['@graph'] as any[]
    expect(graph).to.deep.include({
      '@id': 'data/',
      '@type': 'Dataset',
      name: 'data',
      hasPart: [{ '@id': 'data/new.csv' }],
    })
    expect(graph).to.deep.include({
      '@id': 'data/new.csv',
      '@type': 'File',
      name: 'new.csv',
      contentSize: '42',
    })
    expect(graph[0].hasPart).to.deep.equal([{ '@id': 'data/' }])
  })
})
