// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { FileUri } from '@theia/core/lib/common/file-uri'
import URI from '@theia/core/lib/common/uri'
import { promises as fs } from 'fs'
import { injectable } from 'inversify'
import { basename, extname, join } from 'path'
import { GoogleDriveImportResult } from '../common/google-drive-oauth-protocol'

const DRIVE_API_URL = 'https://www.googleapis.com/drive/v3'
const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder'
const SHORTCUT_MIME_TYPE = 'application/vnd.google-apps.shortcut'
const GOOGLE_MIME_PREFIX = 'application/vnd.google-apps.'

interface DriveFile {
  id: string
  name: string
  mimeType: string
  capabilities?: {
    canDownload?: boolean
  }
}

interface DriveFileList {
  nextPageToken?: string
  files?: DriveFile[]
}

interface ExportFormat {
  mimeType: string
  extension: string
}

const EXPORT_FORMATS: Record<string, ExportFormat> = {
  'application/vnd.google-apps.document': {
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    extension: '.docx',
  },
  'application/vnd.google-apps.spreadsheet': {
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    extension: '.xlsx',
  },
  'application/vnd.google-apps.presentation': {
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    extension: '.pptx',
  },
  'application/vnd.google-apps.drawing': {
    mimeType: 'application/pdf',
    extension: '.pdf',
  },
}

@injectable()
export class GoogleDriveImporter {
  async import(
    accessToken: string,
    selectedFileIds: string[],
    destinationUri: string,
  ): Promise<GoogleDriveImportResult> {
    const destination = new URI(destinationUri)
    if (destination.scheme !== 'file') {
      throw new Error('Google Drive imports currently require a local folder.')
    }

    const destinationPath = FileUri.fsPath(destination)
    const destinationStat = await fs.stat(destinationPath)
    if (!destinationStat.isDirectory()) {
      throw new Error('The Google Drive import destination is not a folder.')
    }

    const result: GoogleDriveImportResult = {
      importedFileCount: 0,
      datasetUris: [],
      warnings: [],
    }

    for (const fileId of selectedFileIds) {
      const item = await this.getFile(accessToken, fileId)
      if (item.mimeType === FOLDER_MIME_TYPE) {
        const folderPath = await this.createUniqueDirectory(
          destinationPath,
          this.safeName(item.name),
        )
        result.datasetUris.push(FileUri.create(folderPath).toString())
        await this.importFolder(accessToken, item, folderPath, result, new Set())
      } else {
        await this.importFile(accessToken, item, destinationPath, result)
      }
    }

    return result
  }

  protected async importFolder(
    accessToken: string,
    folder: DriveFile,
    destinationPath: string,
    result: GoogleDriveImportResult,
    visitedFolderIds: Set<string>,
  ): Promise<void> {
    if (visitedFolderIds.has(folder.id)) {
      result.warnings.push(`Skipped repeated folder: ${folder.name}`)
      return
    }
    visitedFolderIds.add(folder.id)

    for (const child of await this.listChildren(accessToken, folder.id)) {
      if (child.mimeType === FOLDER_MIME_TYPE) {
        const childPath = await this.createUniqueDirectory(
          destinationPath,
          this.safeName(child.name),
        )
        await this.importFolder(accessToken, child, childPath, result, visitedFolderIds)
      } else {
        await this.importFile(accessToken, child, destinationPath, result)
      }
    }
  }

  protected async importFile(
    accessToken: string,
    file: DriveFile,
    destinationPath: string,
    result: GoogleDriveImportResult,
  ): Promise<void> {
    if (file.mimeType === SHORTCUT_MIME_TYPE) {
      result.warnings.push(`Skipped Google Drive shortcut: ${file.name}`)
      return
    }
    if (file.capabilities?.canDownload === false) {
      result.warnings.push(`Download is not permitted for: ${file.name}`)
      return
    }

    let downloadUrl: URL
    let fileName = this.safeName(file.name)
    if (file.mimeType.startsWith(GOOGLE_MIME_PREFIX)) {
      const format = EXPORT_FORMATS[file.mimeType]
      if (!format) {
        result.warnings.push(`Unsupported Google file type: ${file.name}`)
        return
      }
      if (!fileName.toLowerCase().endsWith(format.extension)) {
        fileName += format.extension
      }
      downloadUrl = new URL(
        `${DRIVE_API_URL}/files/${encodeURIComponent(file.id)}/export`,
      )
      downloadUrl.searchParams.set('mimeType', format.mimeType)
    } else {
      downloadUrl = new URL(`${DRIVE_API_URL}/files/${encodeURIComponent(file.id)}`)
      downloadUrl.searchParams.set('alt', 'media')
      downloadUrl.searchParams.set('supportsAllDrives', 'true')
    }

    const targetPath = await this.uniquePath(destinationPath, fileName)
    await this.download(accessToken, downloadUrl, targetPath)
    result.importedFileCount += 1
  }

  protected async getFile(accessToken: string, fileId: string): Promise<DriveFile> {
    const url = new URL(`${DRIVE_API_URL}/files/${encodeURIComponent(fileId)}`)
    url.searchParams.set('fields', 'id,name,mimeType,capabilities(canDownload)')
    url.searchParams.set('supportsAllDrives', 'true')
    return this.requestJson<DriveFile>(accessToken, url)
  }

  protected async listChildren(
    accessToken: string,
    folderId: string,
  ): Promise<DriveFile[]> {
    const files: DriveFile[] = []
    let pageToken: string | undefined

    do {
      const url = new URL(`${DRIVE_API_URL}/files`)
      url.searchParams.set(
        'q',
        `'${folderId.replace(/'/g, "\\'")}' in parents and trashed = false`,
      )
      url.searchParams.set(
        'fields',
        'nextPageToken,files(id,name,mimeType,capabilities(canDownload))',
      )
      url.searchParams.set('pageSize', '1000')
      url.searchParams.set('supportsAllDrives', 'true')
      url.searchParams.set('includeItemsFromAllDrives', 'true')
      if (pageToken) {
        url.searchParams.set('pageToken', pageToken)
      }

      const page = await this.requestJson<DriveFileList>(accessToken, url)
      files.push(...(page.files ?? []))
      pageToken = page.nextPageToken
    } while (pageToken)

    return files
  }

  protected async requestJson<T>(accessToken: string, url: URL): Promise<T> {
    const response = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    if (!response.ok) {
      throw new Error(await this.responseError(response, 'Google Drive request failed'))
    }
    return (await response.json()) as T
  }

  protected async download(
    accessToken: string,
    url: URL,
    targetPath: string,
  ): Promise<void> {
    const response = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    if (!response.ok) {
      throw new Error(await this.responseError(response, 'Google Drive download failed'))
    }

    const temporaryPath = `${targetPath}.rockit-download-${Date.now()}`
    const fileHandle = await fs.open(temporaryPath, 'wx')
    try {
      if (response.body) {
        const reader = response.body.getReader()
        while (true) {
          const chunk = await reader.read()
          if (chunk.done) {
            break
          }
          await fileHandle.write(chunk.value)
        }
      } else {
        await fileHandle.write(new Uint8Array(await response.arrayBuffer()))
      }
      await fileHandle.close()
      await fs.rename(temporaryPath, targetPath)
    } catch (error) {
      await fileHandle.close().catch(() => undefined)
      await fs.unlink(temporaryPath).catch(() => undefined)
      throw error
    }
  }

  protected async responseError(response: Response, prefix: string): Promise<string> {
    const body = await response.text().catch(() => '')
    const detail = body.trim().slice(0, 500) || response.statusText
    return `${prefix} (HTTP ${response.status})${detail ? `: ${detail}` : ''}`
  }

  protected safeName(name: string): string {
    const withoutControlCharacters = Array.from(name, (character) =>
      character.charCodeAt(0) <= 31 ? '_' : character,
    ).join('')
    const sanitized = withoutControlCharacters
      .replace(/[<>:"/\\|?*]/g, '_')
      .replace(/[. ]+$/g, '')
      .trim()
      .slice(0, 200)
    if (!sanitized || sanitized === '.' || sanitized === '..') {
      return 'untitled'
    }
    return sanitized
  }

  protected async createUniqueDirectory(
    parentPath: string,
    name: string,
  ): Promise<string> {
    const directoryPath = await this.uniquePath(parentPath, name)
    await fs.mkdir(directoryPath)
    return directoryPath
  }

  protected async uniquePath(parentPath: string, name: string): Promise<string> {
    const extension = extname(name)
    const stem = basename(name, extension)
    let candidate = join(parentPath, name)
    let suffix = 2
    while (await this.exists(candidate)) {
      candidate = join(parentPath, `${stem} (${suffix})${extension}`)
      suffix += 1
    }
    return candidate
  }

  protected async exists(path: string): Promise<boolean> {
    try {
      await fs.access(path)
      return true
    } catch {
      return false
    }
  }
}
