// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { openAsBlob } = require('node:fs')
const { createHash } = require('node:crypto')
const { basename } = require('node:path')
const { open } = require('node:fs/promises')

class RohubApiError extends Error {
  constructor(message, status, url, payload) {
    super(`${message} (${status}) at ${url}: ${payloadSummary(payload)}`)
    this.name = 'RohubApiError'
    this.status = status
    this.url = url
    this.payload = payload
  }
}

class RohubClient {
  constructor({ baseUrl, fetchImpl = globalThis.fetch, timeoutMs = 120000,
    uploadTimeoutMs = 30 * 60 * 1000, fileBlob = openAsBlob }) {
    if (typeof fetchImpl !== 'function') {
      throw new Error('A fetch implementation is required.')
    }
    this.baseUrl = normalizeApiBaseUrl(baseUrl)
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
    this.uploadTimeoutMs = uploadTimeoutMs
    this.fileBlob = fileBlob
  }

  async uploadCrate(zipPath, accessToken) {
    const body = new FormData()
    body.set('file', await this.fileBlob(zipPath, { type: 'application/zip' }), 'ro-crate.zip')
    return this.requestJson('ros/upload/', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${requireText(accessToken, 'An ROHub access token is required.')}`,
      },
      body,
    }, 'ROHub RO-Crate ZIP upload failed', this.uploadTimeoutMs)
  }

  getJob(identifier, accessToken) {
    const id = requireText(identifier, 'An ROHub job identifier is required.')
    return this.authorizedJson(`jobs/${encodeURIComponent(id)}/`, accessToken, 'ROHub job lookup failed')
  }

  deleteResearchObject(identifier, accessToken) {
    const id = requireText(identifier, 'An ROHub Research Object identifier is required.')
    return this.requestJson(`ros/${encodeURIComponent(id)}/`, { method: 'DELETE', headers: {
      accept: 'application/json',
      authorization: `Bearer ${requireText(accessToken, 'An ROHub access token is required.')}`,
    } }, 'ROHub Research Object deletion failed')
  }

  async whoAmI(accessToken, timeoutMs = this.timeoutMs) {
    const profile = await this.authorizedJson(
      'users/whoami/', accessToken, 'ROHub connection validation failed', 'application/json', timeoutMs,
    )
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
      throw new Error('ROHub connection validation returned an invalid response.')
    }
    return profile
  }

  async listResearchObjects(owner, accessToken, { timeoutMs = 3000, maxPages = 20 } = {}) {
    const endpoint = new URL('search/ros/', this.baseUrl)
    endpoint.searchParams.set('owner', requireText(owner, 'An ROHub owner is required.'))
    const deadline = Date.now() + timeoutMs
    const visited = new Set()
    const results = []
    let url = endpoint
    while (url) {
      if (url.origin !== endpoint.origin || url.pathname !== endpoint.pathname) {
        throw new Error('ROHub returned an unexpected pagination URL.')
      }
      url.searchParams.set('owner', owner)
      if (visited.has(url.href) || visited.size >= maxPages || Date.now() >= deadline) {
        throw new Error('ROHub Research Object lookup exceeded its limit.')
      }
      visited.add(url.href)
      const page = await this.requestJson(url.href, {
        method: 'GET',
        headers: { accept: 'application/json',
          authorization: `Bearer ${requireText(accessToken, 'An ROHub access token is required.')}` },
      }, 'ROHub Research Object lookup failed', Math.max(1, deadline - Date.now()))
      if (!page || !Array.isArray(page.results)) throw new Error('ROHub returned an invalid Research Object list.')
      results.push(...page.results)
      url = page.next ? new URL(page.next, url) : undefined
    }
    return results
  }

  getResearchObject(identifier, accessToken) {
    const id = requireText(identifier, 'An ROHub Research Object identifier is required.')
    return this.authorizedJson(
      `ros/${encodeURIComponent(id)}/`,
      accessToken,
      'ROHub Research Object lookup failed',
    )
  }

  downloadCrateMetadata(identifier, accessToken) {
    const id = requireText(identifier, 'An ROHub Research Object identifier is required.')
    return this.authorizedJson(
      `ros/${encodeURIComponent(id)}/crate/download/`,
      accessToken,
      'ROHub RO-Crate metadata download failed',
      'application/ld+json',
    )
  }

  async listObjects(path, accessToken) {
    const first = new URL(path, this.baseUrl)
    const visited = new Set()
    const results = []
    let url = first
    while (url) {
      if (url.origin !== first.origin || url.pathname !== first.pathname || visited.has(url.href) || visited.size >= 1000) {
        throw new Error('ROHub returned invalid resource pagination.')
      }
      visited.add(url.href)
      const page = await this.authorizedJson(url.href, accessToken, 'ROHub resource lookup failed')
      if (!Array.isArray(page?.results)) throw new Error('ROHub returned an invalid resource list.')
      results.push(...page.results)
      url = page.next ? new URL(page.next, url) : undefined
    }
    return results
  }

  listResources(id, token) { return this.listObjects(`ros/${encodeURIComponent(id)}/resources/`, token) }
  listFolders(id, token) { return this.listObjects(`ros/${encodeURIComponent(id)}/folders/`, token) }
  getAuthors(id, token) { return this.authorizedJson(`ros/${encodeURIComponent(id)}/authors/`, token, 'ROHub author lookup failed') }
  getKeywords(id, token) { return this.authorizedJson(`ros/${encodeURIComponent(id)}/keywords/`, token, 'ROHub keyword lookup failed') }
  async getLicense(id, token) {
    try { return await this.authorizedJson(`ros/${encodeURIComponent(id)}/license/`, token, 'ROHub licence lookup failed') }
    catch (error) { if (error instanceof RohubApiError && error.status === 404) return null; throw error }
  }
  listResearchAreas(token) { return this.listObjects('research-areas/?page_size=200', token) }
  listLicenses(token) { return this.listObjects('search/licenses/?page_size=200', token) }
  async searchUsers(search, token) {
    const values = await this.listObjects(`search/users/?search=${encodeURIComponent(search)}&page_size=100`, token)
    return values.filter(v => !v.other)
  }
  createExternalUser(data, token) { return this.mutate('external_users/', 'POST', data, token) }
  setAuthors(id, agents, token) {
    return agents.length ? this.mutate(`ros/${encodeURIComponent(id)}/authors/`, 'POST', { ro: id, agents }, token)
      : this.remove(`ros/${encodeURIComponent(id)}/authors/`, token)
  }
  setKeywords(id, value, token) {
    return value.length ? this.mutate(`ros/${encodeURIComponent(id)}/keywords/`, 'POST', { value }, token)
      : this.remove(`ros/${encodeURIComponent(id)}/keywords/`, token)
  }
  setLicense(id, identifier, token) {
    return identifier ? this.mutate(`ros/${encodeURIComponent(id)}/license/`, 'POST', { identifier }, token)
      : this.remove(`ros/${encodeURIComponent(id)}/license/`, token)
  }
  getResource(id, token) { return this.authorizedJson(`resources/${encodeURIComponent(id)}/`, token, 'ROHub file lookup failed') }
  deleteResource(id, token) { return this.remove(`resources/${encodeURIComponent(id)}/`, token) }
  remove(path, token) {
    return this.requestJson(path, { method: 'DELETE', headers: {
      authorization: `Bearer ${requireText(token, 'An ROHub access token is required.')}`,
    } }, 'ROHub association removal failed')
  }

  mutate(path, method, data, token) {
    return this.requestJson(path, { method, headers: { accept: 'application/json',
      authorization: `Bearer ${requireText(token, 'An ROHub access token is required.')}`,
      'content-type': 'application/json' }, body: JSON.stringify(data) }, 'ROHub update failed')
  }

  updateResearchObject(id, data, token) {
    // Use the official SDK's PUT/form contract for native RO fields.
    // Empty lists produce no form fields (requests.put(data=...) behaves the same).
    const body = new URLSearchParams()
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined || value === null) continue
      for (const item of Array.isArray(value) ? value : [value]) body.append(key, String(item))
    }
    return this.requestJson(`ros/${encodeURIComponent(id)}/`, { method: 'PUT',
      headers: { accept: 'application/json', authorization: `Bearer ${requireText(token, 'An ROHub access token is required.')}` }, body,
    }, 'ROHub metadata update failed [PUT]')
  }
  updateResource(id, data, token) { return this.mutate(`resources/${encodeURIComponent(id)}/`, 'PATCH', data, token) }
  createFolder(id, data, token) { return this.mutate(`ros/${encodeURIComponent(id)}/folders/`, 'POST', data, token) }
  async uploadResource(roId, resourceId, filePath, metadata, token) {
    const body = new FormData()
    body.set('file', await this.fileBlob(filePath), basename(filePath))
    for (const [key, value] of Object.entries(metadata)) if (value !== undefined && value !== null) body.set(key, String(value))
    return this.requestJson(resourceId ? `resources/${encodeURIComponent(resourceId)}/` : `ros/${encodeURIComponent(roId)}/resources/`, {
      method: resourceId ? 'PATCH' : 'POST', headers: { accept: 'application/json',
        authorization: `Bearer ${requireText(token, 'An ROHub access token is required.')}` }, body,
    }, 'ROHub file upload failed', this.uploadTimeoutMs)
  }

  async resourceHash(downloadUrl, token) {
    const url = new URL(downloadUrl, this.baseUrl)
    if (!['https:', 'http:'].includes(url.protocol)) throw new Error('ROHub returned an invalid file download URL.')
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this.uploadTimeoutMs)
    try {
      // Signed storage URLs are allowed, but only the API origin receives the bearer token.
      const headers = url.origin === new URL(this.baseUrl).origin
        ? { authorization: `Bearer ${requireText(token, 'An ROHub access token is required.')}` } : {}
      const response = await this.fetchImpl(url.href, { headers, redirect: 'follow', signal: controller.signal })
      if (!response.ok || !response.body) throw new Error(`Could not download ROHub file for comparison (${response.status}).`)
      const hash = createHash('sha256')
      for await (const chunk of response.body) hash.update(chunk)
      return hash.digest('hex')
    } finally { clearTimeout(timeout) }
  }

  async downloadResource(downloadUrl, destination, token) {
    const url = new URL(downloadUrl, this.baseUrl)
    if (!['https:', 'http:'].includes(url.protocol)) throw new Error('ROHub returned an invalid file download URL.')
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this.uploadTimeoutMs)
    const headers = url.origin === new URL(this.baseUrl).origin
      ? { authorization: `Bearer ${requireText(token, 'An ROHub access token is required.')}` } : {}
    let file
    try {
      const response = await this.fetchImpl(url.href, { headers, redirect: 'follow', signal: controller.signal })
      if (!response.ok || !response.body) throw new Error(`Could not download ROHub file (${response.status}).`)
      file = await open(destination, 'wx')
      const hash = createHash('sha256')
      for await (const chunk of response.body) {
        hash.update(chunk)
        let offset = 0
        while (offset < chunk.length) {
          const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset)
          if (!bytesWritten) throw new Error('ROHub resource download stopped writing unexpectedly.')
          offset += bytesWritten
        }
      }
      await file.close()
      file = undefined
      return hash.digest('hex')
    } finally {
      if (file) await file.close()
      clearTimeout(timeout)
    }
  }

  authorizedJson(path, accessToken, errorPrefix, accept = 'application/json', timeoutMs = this.timeoutMs) {
    return this.requestJson(path, {
      method: 'GET',
      headers: {
        accept,
        authorization: `Bearer ${requireText(accessToken, 'An ROHub access token is required.')}`,
      },
    }, errorPrefix, timeoutMs)
  }

  async requestJson(path, init, errorPrefix, timeoutMs = this.timeoutMs) {
    const url = new URL(path, this.baseUrl).toString()
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await this.fetchImpl(url, {
        ...init,
        redirect: 'follow',
        signal: controller.signal,
      })
      const payload = await readResponsePayload(response)
      if (!response.ok) {
        throw new RohubApiError(errorPrefix, response.status, response.url || url, payload)
      }
      return payload
    } catch (error) {
      if (error instanceof RohubApiError) throw error
      const detail = error instanceof Error ? error.message : String(error)
      const message = controller.signal.aborted
        ? `${errorPrefix} timed out at ${url}.`
        : `${errorPrefix} could not reach ${url}: ${detail}`
      throw new Error(message, { cause: error })
    } finally {
      clearTimeout(timeout)
    }
  }
}

function rohubPortalUrl(baseUrl) {
  const url = new URL(baseUrl)
  if (['api.rohub.org', 'rohub.org', 'www.rohub.org'].includes(url.hostname.toLowerCase())) {
    return 'https://www.rohub.org/'
  }
  return url.origin + '/'
}

function normalizeApiBaseUrl(value) {
  const text = requireText(value, 'An ROHub base URL is required.')
  const parsed = new URL(text)
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('The ROHub base URL must use HTTP or HTTPS.')
  }
  if (['rohub.org', 'www.rohub.org'].includes(parsed.hostname.toLowerCase())) {
    parsed.hostname = 'api.rohub.org'
    parsed.port = ''
    parsed.pathname = '/api/'
  }
  const trimmedPath = parsed.pathname.replace(/\/+$/, '')
  parsed.pathname = !trimmedPath || trimmedPath === '/'
    ? '/api/'
    : `${trimmedPath}/`
  parsed.search = ''
  parsed.hash = ''
  return parsed.toString()
}

function requireText(value, message) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(message)
  return value.trim()
}

async function readResponsePayload(response) {
  const text = await response.text()
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function payloadSummary(payload) {
  if (typeof payload === 'string') return payload.slice(0, 500)
  if (payload && typeof payload === 'object') {
    const message = payload.detail ?? payload.message ?? payload.error_description ?? payload.error
    if (typeof message === 'string') return message.slice(0, 500)
  }
  try {
    return JSON.stringify(payload).slice(0, 500)
  } catch {
    return String(payload).slice(0, 500)
  }
}

module.exports = { RohubApiError, RohubClient, normalizeApiBaseUrl, rohubPortalUrl }
