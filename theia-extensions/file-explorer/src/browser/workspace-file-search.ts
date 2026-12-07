// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import URI from '@theia/core/lib/common/uri'
import { FileService } from '@theia/filesystem/lib/browser/file-service'
import { FileStat } from '@theia/filesystem/lib/common/files'
import { FileSearchService } from '@theia/file-search/lib/common/file-search-service'

/**
 * Lists files below a workspace URI without passing virtual filesystems to the
 * native ripgrep process, which can only search real local directories.
 */
export async function findWorkspaceFiles(
  root: URI,
  fileSearchService: FileSearchService,
  fileService: FileService,
): Promise<string[]> {
  if (root.scheme === 'file') {
    return fileSearchService.find('', { rootUris: [root.toString()], useGitIgnore: false })
  }

  const rootStat = await fileService.resolve(root)
  const files: string[] = []
  const pending: FileStat[] = [rootStat]
  while (pending.length > 0) {
    const current = pending.pop()
    if (!current) {
      continue
    }
    if (current.isFile) {
      files.push(current.resource.toString())
    } else if (current.children) {
      pending.push(...current.children)
    }
  }
  return files
}
