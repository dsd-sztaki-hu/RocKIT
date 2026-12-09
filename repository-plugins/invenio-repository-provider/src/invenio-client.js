// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

function normalizeBaseUrl(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('An InvenioRDM base URL is required.')
  const url = new URL(value.trim())
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('The InvenioRDM base URL must be an HTTP or HTTPS repository URL.')
  }
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/api$/i, '') || '/'
  return url.toString().replace(/\/+$/, '')
}

class InvenioClient {
  constructor({ baseUrl, token, fetchImpl = globalThis.fetch, timeoutMs = 15000 }) {
    this.baseUrl = normalizeBaseUrl(baseUrl)
    if (typeof token !== 'string' || !token.trim()) throw new Error('An InvenioRDM API token is required.')
    if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required.')
    this.token = token.trim()
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
  }

  async listUserRecords() {
    const url = `${this.baseUrl}/api/user/records?size=1`
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { accept: 'application/json', authorization: `Bearer ${this.token}` },
        redirect: 'error',
        signal: controller.signal,
      })
      if (!response.ok) {
        throw new Error(`InvenioRDM connection validation failed (HTTP ${response.status}). Check the repository URL and API token.`)
      }
      const payload = await response.json()
      if (!payload || !payload.hits || !Array.isArray(payload.hits.hits)) {
        throw new Error('The server did not return an InvenioRDM user records response.')
      }
      return payload
    } finally {
      clearTimeout(timeout)
    }
  }
}

module.exports = { InvenioClient, normalizeBaseUrl }
