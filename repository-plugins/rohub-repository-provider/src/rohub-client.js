// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { openAsBlob } = require('node:fs')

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
    const id = requireText(identifier, 'An ROHub import job identifier is required.')
    return this.authorizedJson(`jobs/${encodeURIComponent(id)}/`, accessToken, 'ROHub import job lookup failed')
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
