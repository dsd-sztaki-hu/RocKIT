// ******************************************************************************************
// Copyright (C) 2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { expect } from 'chai'
import URI from '@theia/core/lib/common/uri'
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom'
const disableJSDOM = enableJSDOM()
import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider'
FrontendApplicationConfigProvider.set({})
import { FileNavigatorContribution } from './navigator-contribution'

after(() => disableJSDOM())

describe('Drive workspace file scan', () => {
  it('finds unignored files absent from the RO-Crate graph', async () => {
    const root = URI.fromFilePath('/Drive/Dataset')
    const contribution = new (FileNavigatorContribution as any)(
      undefined, undefined, undefined, undefined, undefined,
    ) as any
    contribution.workspaceService = {
      tryGetRoots: () => [{ resource: root }],
      getWorkspaceRootUri: () => root,
    }
    contribution.fileSearchService = {
      find: async () => [
        root.resolve('old.csv').toString(),
        root.resolve('data/new.csv').toString(),
        root.resolve('ro-crate-metadata.json').toString(),
        root.resolve('.rockit/ignored.txt').toString(),
      ],
    }
    contribution.fileService = {}
    contribution.appStateService = {
      roCrate: { '@graph': [
        { '@id': './', '@type': 'Dataset' },
        { '@id': 'old.csv', '@type': 'File' },
      ] },
    }
    contribution.roCrateIgnoredFilesService = {
      isIgnoredPath: (path: string) => path.startsWith('.rockit/'),
    }

    expect(await contribution.scanUnrepresentedWorkspaceFiles()).to.deep.equal([
      {
        path: 'data/new.csv',
        isDirectory: false,
        uri: root.resolve('data/new.csv').toString(),
      },
    ])
  })

  it('can add chosen files to memory without starting another Save', async () => {
    const contribution = new (FileNavigatorContribution as any)(
      undefined, undefined, undefined, undefined, undefined,
    ) as any
    const file = { path: 'new.csv', isDirectory: false }
    let persisted = false
    contribution.resolveResourcesForRoCrateAction = () => [file]
    contribution.canIncludeResource = () => true
    contribution.roCrateIgnoredFilesService = { getIgnoredPaths: () => [] }
    contribution.roCrateDescriptionOperationsService = {
      includeResources: async () => ({
        updatedIgnoredRules: false,
        addedDescriptionCount: 1,
        updatedMetadata: true,
      }),
    }
    contribution.persistRoCrateDescriptionState = async () => {
      persisted = true
      return true
    }

    const result = await contribution.includeSelectedFilesInRoCrateDescription({
      resources: [file], silent: true, persist: false,
    })

    expect(result.updatedMetadata).to.equal(true)
    expect(persisted).to.equal(false)
  })
})

describe('New resource entity prompt', () => {
  function setup() {
    const root = URI.fromFilePath('/workspace')
    const contribution = new (FileNavigatorContribution as any)(
      undefined, undefined, undefined, undefined, undefined,
    ) as any
    contribution.workspaceService = {
      tryGetRoots: () => [{ resource: root }],
      getWorkspaceRootUri: () => root,
    }
    contribution.appStateService = { roCrate: { '@graph': [] } }
    contribution.roCrateIgnoredFilesService = { isIgnoredPath: () => false }
    contribution.fileService = { exists: async () => true }
    const prompts: any[] = []
    const included: any[] = []
    contribution.confirmNewResourceEntity = async (...args: any[]) => {
      prompts.push(args)
      return true
    }
    contribution.includeSelectedFilesInRoCrateDescription = async (options: any) => included.push(options)
    contribution.messageService = { error: (error: string) => { throw new Error(error) } }
    return { contribution, root, prompts, included }
  }

  for (const isDirectory of [false, true]) {
    it(`offers a ${isDirectory ? 'Dataset' : 'File'} entity without saving`, async () => {
      const { contribution, root, prompts, included } = setup()
      const uri = root.resolve('new-item')
      await contribution.offerNewResourceEntity(uri, isDirectory)
      expect(prompts).to.deep.equal([['new-item', isDirectory]])
      expect(included).to.deep.equal([{
        resources: [{ path: 'new-item', isDirectory, uri }], persist: false,
      }])
    })
  }

  it('leaves metadata untouched when declined', async () => {
    const { contribution, root, included } = setup()
    contribution.confirmNewResourceEntity = async () => false
    await contribution.offerNewResourceEntity(root.resolve('new.txt'), false)
    expect(included).to.deep.equal([])
  })

  for (const reason of ['no crate', 'ignored', 'represented', 'metadata']) {
    it(`does not prompt for ${reason}`, async () => {
      const { contribution, root, prompts, included } = setup()
      if (reason === 'no crate') contribution.appStateService.roCrate = undefined
      if (reason === 'ignored') contribution.roCrateIgnoredFilesService.isIgnoredPath = () => true
      if (reason === 'represented') contribution.hasRoCrateDescription = () => true
      await contribution.offerNewResourceEntity(root.resolve(
        reason === 'metadata' ? 'ro-crate-metadata.json' : 'new.txt',
      ), false)
      expect(prompts).to.deep.equal([])
      expect(included).to.deep.equal([])
    })
  }

  for (const reason of ['workspace switched', 'deleted', 'already added']) {
    it(`rechecks after confirmation: ${reason}`, async () => {
      const { contribution, root, included } = setup()
      contribution.confirmNewResourceEntity = async () => {
        if (reason === 'workspace switched') {
          contribution.workspaceService.tryGetRoots = () => [{ resource: URI.fromFilePath('/other') }]
        }
        if (reason === 'deleted') contribution.fileService.exists = async () => false
        if (reason === 'already added') contribution.hasRoCrateDescription = () => true
        return true
      }
      await contribution.offerNewResourceEntity(root.resolve('new.txt'), false)
      expect(included).to.deep.equal([])
    })
  }
})
