// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { randomBytes } = require('node:crypto')

const GOOGLE_DRIVE_API_URL = 'https://www.googleapis.com/drive/v3'
const GOOGLE_DRIVE_UPLOAD_API_URL = 'https://www.googleapis.com/upload/drive/v3'
const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder'
const DEFAULT_FILE_FIELDS =
  'id,name,mimeType,driveId,parents,trashed,size,createdTime,modifiedTime,version,headRevisionId,md5Checksum,capabilities(canDownload,canEdit,canDelete)'
const DEFAULT_CHANGE_FIELDS = `nextPageToken,newStartPageToken,changes(fileId,removed,time,file(${DEFAULT_FILE_FIELDS}))`
const ERROR_BODY_LIMIT = 2_000

class GoogleDriveApiError extends Error {
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'GoogleDriveApiError'
    this.code = code
    this.retryable = options.retryable
    this.retryAfterMs = options.retryAfterMs
    this.details = options.details
  }

  toProviderError(operation) {
    return {
      type: 'remote-storage-provider-error',
      code: this.code,
      message: this.message,
      providerId: 'google-drive',
      ...(operation ? { operation } : {}),
      ...(this.retryable !== undefined ? { retryable: this.retryable } : {}),
      ...(this.retryAfterMs !== undefined ? { retryAfterMs: this.retryAfterMs } : {}),
      ...(this.details ? { details: copyJson(this.details) } : {}),
    }
  }
}

/**
 * UI-independent Google Drive v3 transport. Authentication is supplied by the
 * OAuth client; consumers supply provider-neutral orchestration separately.
 */
class GoogleDriveApiClient {
  constructor(oauthClient, options = {}) {
    this.oauthClient = oauthClient
    this.fetch = options.fetch ?? globalThis.fetch
    this.apiUrl = options.apiUrl ?? GOOGLE_DRIVE_API_URL
    this.uploadApiUrl = options.uploadApiUrl ?? GOOGLE_DRIVE_UPLOAD_API_URL
    this.randomBytes = options.randomBytes ?? randomBytes
    this.now = options.now ?? Date.now
  }

  async getFile(fileId, fields = DEFAULT_FILE_FIELDS) {
    return this.requestJson(`/files/${encodeURIComponent(fileId)}`, {
      query: { fields, supportsAllDrives: true },
    })
  }

  async listFiles(query = {}) {
    return this.requestJson('/files', {
      query: {
        pageSize: 1000,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        fields: `nextPageToken,files(${DEFAULT_FILE_FIELDS})`,
        ...query,
      },
    })
  }

  async listChildren(folderId) {
    const files = []
    let pageToken
    do {
      const page = await this.listFiles({
        q: `'${escapeDriveQueryLiteral(folderId)}' in parents and trashed = false`,
        ...(pageToken ? { pageToken } : {}),
      })
      files.push(...(page.files ?? []))
      pageToken = page.nextPageToken
    } while (pageToken)
    return files
  }

  async downloadFile(fileId) {
    return this.requestBytes(`/files/${encodeURIComponent(fileId)}`, {
      query: { alt: 'media', supportsAllDrives: true },
    })
  }

  async downloadRevision(fileId, revisionId) {
    return this.requestBytes(
      `/files/${encodeURIComponent(fileId)}/revisions/${encodeURIComponent(revisionId)}`,
      { query: { alt: 'media', acknowledgeAbuse: true } },
    )
  }

  async exportFile(fileId, mimeType) {
    return this.requestBytes(`/files/${encodeURIComponent(fileId)}/export`, {
      query: { mimeType },
    })
  }

  async createFolder(parentId, name, fields = DEFAULT_FILE_FIELDS) {
    return this.requestJson('/files', {
      method: 'POST',
      query: { supportsAllDrives: true, fields },
      json: { name, parents: [parentId], mimeType: FOLDER_MIME_TYPE },
    })
  }

  async createFile(parentId, name, mimeType, content, fields = DEFAULT_FILE_FIELDS) {
    const boundary = `rockit_${base64Url(this.randomBytes(24))}`
    const prefix = [
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      JSON.stringify({ name, parents: [parentId], mimeType }),
      `--${boundary}`,
      `Content-Type: ${mimeType}`,
      '',
    ].join('\r\n')
    const suffix = `\r\n--${boundary}--\r\n`
    const body = concatBytes(
      new TextEncoder().encode(`${prefix}\r\n`),
      content,
      new TextEncoder().encode(suffix),
    )
    return this.requestJson('/files', {
      baseUrl: this.uploadApiUrl,
      method: 'POST',
      query: { uploadType: 'multipart', supportsAllDrives: true, fields },
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: toArrayBuffer(body),
    })
  }

  async updateFileContent(fileId, mimeType, content, fields = DEFAULT_FILE_FIELDS) {
    return this.requestJson(`/files/${encodeURIComponent(fileId)}`, {
      baseUrl: this.uploadApiUrl,
      method: 'PATCH',
      query: { uploadType: 'media', supportsAllDrives: true, fields },
      headers: { 'Content-Type': mimeType },
      body: toArrayBuffer(content),
    })
  }

  async updateFileMetadata(fileId, metadata, options = {}) {
    return this.requestJson(`/files/${encodeURIComponent(fileId)}`, {
      method: 'PATCH',
      query: {
        supportsAllDrives: true,
        fields: options.fields ?? DEFAULT_FILE_FIELDS,
        ...(options.addParents ? { addParents: options.addParents } : {}),
        ...(options.removeParents ? { removeParents: options.removeParents } : {}),
      },
      json: metadata,
    })
  }

  async deleteFile(fileId) {
    await this.request(`/files/${encodeURIComponent(fileId)}`, {
      method: 'DELETE',
      query: { supportsAllDrives: true },
      responseType: 'none',
      acceptedStatuses: [404],
    })
  }

  async getStartPageToken(driveId) {
    return this.requestJson('/changes/startPageToken', {
      query: {
        supportsAllDrives: true,
        ...(driveId ? { driveId } : {}),
      },
    })
  }

  async listChangesPage(pageToken, driveId) {
    return this.requestJson('/changes', {
      query: {
        pageToken,
        pageSize: 1000,
        includeRemoved: true,
        includeItemsFromAllDrives: true,
        supportsAllDrives: true,
        spaces: 'drive',
        fields: DEFAULT_CHANGE_FIELDS,
        ...(driveId ? { driveId } : {}),
      },
    })
  }

  async requestJson(path, options = {}) {
    return this.request(path, { ...options, responseType: 'json' })
  }

  async requestBytes(path, options = {}) {
    return this.request(path, { ...options, responseType: 'bytes' })
  }

  async request(path, options = {}) {
    const method = options.method ?? 'GET'
    const url = buildUrl(options.baseUrl ?? this.apiUrl, path, options.query)
    let accessToken
    try {
      accessToken = await this.oauthClient.getAccessToken()
    } catch (error) {
      throw normalizeAuthenticationError(error)
    }
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      ...options.headers,
    }
    let body = options.body
    if (options.json !== undefined) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(options.json)
    }

    let response
    try {
      response = await this.fetch(url.toString(), { method, headers, body })
    } catch (error) {
      throw networkError(error, method, url)
    }
    if (!response.ok && !(options.acceptedStatuses ?? []).includes(response.status)) {
      throw await responseError(response, method, url, this.now())
    }
    if (options.responseType === 'none' || response.status === 204) {
      return undefined
    }
    if (options.responseType === 'bytes') {
      return new Uint8Array(await response.arrayBuffer())
    }
    const text = await response.text()
    if (!text.trim()) {
      return undefined
    }
    try {
      return JSON.parse(text)
    } catch {
      throw new GoogleDriveApiError(
        'internal',
        `Google Drive returned invalid JSON for ${method} ${url.pathname}.`,
        {
          retryable: false,
          details: {
            method,
            url: url.toString(),
            httpStatus: response.status,
            responseBody: text.slice(0, ERROR_BODY_LIMIT),
          },
        },
      )
    }
  }
}

function normalizeAuthenticationError(error) {
  if (error instanceof GoogleDriveApiError) {
    return error
  }
  if (
    error?.code === 'authentication-required' ||
    error?.code === 'authentication-expired'
  ) {
    return new GoogleDriveApiError(error.code, error.message, {
      retryable: error.retryable,
    })
  }
  return new GoogleDriveApiError(
    'temporarily-unavailable',
    error instanceof Error ? error.message : String(error),
    { retryable: true },
  )
}

async function responseError(response, method, url, now) {
  const responseBody = await response.text().catch(() => '')
  let googleError
  try {
    googleError = JSON.parse(responseBody)?.error
  } catch {
    googleError = undefined
  }
  const reasons = Array.isArray(googleError?.errors)
    ? googleError.errors
        .map((item) => item?.reason)
        .filter((reason) => typeof reason === 'string')
    : []
  const code = mapErrorCode(response.status, reasons, googleError?.status)
  const retryAfterMs = parseRetryAfter(response.headers?.get?.('retry-after'), now)
  const googleMessage =
    typeof googleError?.message === 'string' ? googleError.message : undefined
  const statusText = response.statusText || undefined
  const detail = googleMessage || responseBody.trim().slice(0, 500) || statusText
  return new GoogleDriveApiError(
    code,
    `Google Drive request failed (HTTP ${response.status})${detail ? `: ${detail}` : ''}`,
    {
      retryable: isRetryable(code),
      retryAfterMs,
      details: {
        method,
        url: url.toString(),
        httpStatus: response.status,
        ...(statusText ? { statusText } : {}),
        ...(googleError?.status ? { googleStatus: googleError.status } : {}),
        ...(googleMessage ? { googleMessage } : {}),
        ...(reasons.length > 0 ? { googleReasons: reasons } : {}),
        ...(Array.isArray(googleError?.errors)
          ? { googleErrors: copyJson(googleError.errors) }
          : {}),
        ...(responseBody
          ? { responseBody: responseBody.slice(0, ERROR_BODY_LIMIT) }
          : {}),
      },
    },
  )
}

function mapErrorCode(status, reasons, googleStatus) {
  const values = new Set([...reasons, googleStatus].filter(Boolean))
  if (status === 401) return 'authentication-expired'
  if (status === 404) return 'not-found'
  if (status === 409) return 'already-exists'
  if (status === 412) return 'revision-mismatch'
  if (
    status === 429 ||
    values.has('rateLimitExceeded') ||
    values.has('userRateLimitExceeded') ||
    values.has('RATE_LIMIT_EXCEEDED')
  ) {
    return 'rate-limited'
  }
  if (
    values.has('storageQuotaExceeded') ||
    values.has('quotaExceeded') ||
    values.has('STORAGE_QUOTA_EXCEEDED')
  ) {
    return 'quota-exceeded'
  }
  if (status === 403) return 'permission-denied'
  if (status >= 500) return 'temporarily-unavailable'
  return 'internal'
}

function isRetryable(code) {
  return code === 'rate-limited' || code === 'temporarily-unavailable'
}

function networkError(error, method, url) {
  const causeCode = error?.cause?.code ?? error?.code
  const offlineCodes = new Set([
    'ENETDOWN',
    'ENETUNREACH',
    'ENOTFOUND',
    'EHOSTUNREACH',
    'ECONNREFUSED',
  ])
  const code = offlineCodes.has(causeCode) ? 'offline' : 'temporarily-unavailable'
  return new GoogleDriveApiError(
    code,
    `Could not reach Google Drive: ${error instanceof Error ? error.message : String(error)}`,
    {
      retryable: true,
      details: {
        method,
        url: url.toString(),
        ...(causeCode ? { causeCode } : {}),
      },
    },
  )
}

function parseRetryAfter(value, now) {
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000)
  }
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined
}

function buildUrl(baseUrl, path, query = {}) {
  const url = new URL(`${baseUrl.replace(/\/$/, '')}/${path.replace(/^\//, '')}`)
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) {
      url.searchParams.set(key, String(value))
    }
  }
  return url
}

function escapeDriveQueryLiteral(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

function concatBytes(...parts) {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0))
  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.byteLength
  }
  return result
}

function toArrayBuffer(bytes) {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

function base64Url(value) {
  return Buffer.from(value)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')
}

function copyJson(value) {
  return JSON.parse(JSON.stringify(value))
}

module.exports = {
  DEFAULT_CHANGE_FIELDS,
  DEFAULT_FILE_FIELDS,
  FOLDER_MIME_TYPE,
  GOOGLE_DRIVE_API_URL,
  GOOGLE_DRIVE_UPLOAD_API_URL,
  GoogleDriveApiClient,
  GoogleDriveApiError,
  escapeDriveQueryLiteral,
  mapErrorCode,
  parseRetryAfter,
}
