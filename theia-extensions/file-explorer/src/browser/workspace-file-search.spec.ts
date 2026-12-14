// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { expect } from 'chai'
import URI from '@theia/core/lib/common/uri'
import { FileService } from '@theia/filesystem/lib/browser/file-service'
import { FileSearchService } from '@theia/file-search/lib/common/file-search-service'
import { findWorkspaceFiles } from './workspace-file-search'

describe('findWorkspaceFiles', () => {
  it('keeps native search for local workspaces', async () => {
    const root = new URI('file:///tmp/dataset')
    const find = async (): Promise<string[]> => ['file:///tmp/dataset/data.csv']
    const resolve = async (): Promise<never> => {
      throw new Error('The file provider should not be traversed for local roots.')
    }

    const result = await findWorkspaceFiles(
      root,
      { find } as unknown as FileSearchService,
      { resolve } as unknown as FileService,
    )

    expect(result).to.deep.equal(['file:///tmp/dataset/data.csv'])
  })

  it('traverses virtual filesystem children without invoking native search', async () => {
    const root = new URI('gdrive://drive/folder/Dataset')
    let nativeSearchCalled = false
    const find = async (): Promise<string[]> => {
      nativeSearchCalled = true
      return []
    }
    const resolve = async () => ({
      resource: root,
      isFile: false,
      isDirectory: true,
      isSymbolicLink: false,
      isReadonly: false,
      children: [
        {
          resource: root.resolve('README.md'),
          isFile: true,
          isDirectory: false,
          isSymbolicLink: false,
          isReadonly: false,
        },
        {
          resource: root.resolve('data'),
          isFile: false,
          isDirectory: true,
          isSymbolicLink: false,
          isReadonly: false,
          children: [
            {
              resource: root.resolve('data/observations.csv'),
              isFile: true,
              isDirectory: false,
              isSymbolicLink: false,
              isReadonly: false,
            },
          ],
        },
      ],
    })

    const result = await findWorkspaceFiles(
      root,
      { find } as unknown as FileSearchService,
      { resolve } as unknown as FileService,
    )

    expect(nativeSearchCalled).to.equal(false)
    expect(result).to.have.members([
      'gdrive://drive/folder/Dataset/README.md',
      'gdrive://drive/folder/Dataset/data/observations.csv',
    ])
  })
})
