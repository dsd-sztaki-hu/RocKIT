// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { normalizeBaseUrl } = require('./invenio-client')

class InvenioDetectOperation {
  constructor({ fetchImpl = globalThis.fetch, timeoutMs = 15000 } = {}) {
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
  }

  async execute(input) {
    let baseUrl
    try { baseUrl = normalizeBaseUrl(input?.baseUrl) } catch { return { supported: false } }
    if (typeof this.fetchImpl !== 'function') return { supported: false }
    // Zenodo uses InvenioRDM too, but its dedicated provider owns Zenodo connections.
    if (['zenodo.org', 'www.zenodo.org', 'sandbox.zenodo.org'].includes(new URL(baseUrl).hostname.toLowerCase())) {
      return { supported: false }
    }
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const response = await this.fetchImpl(`${baseUrl}/api/records?size=1`, {
        method: 'GET', headers: { accept: 'application/json' },
        redirect: 'error', signal: controller.signal,
      })
      if (!response.ok || !/^application\/(?:[\w.-]+\+)?json(?:;|$)/i.test(response.headers?.get('content-type') || '')) {
        return { supported: false }
      }
      const payload = await response.json()
      return { supported: Boolean(payload?.hits && Array.isArray(payload.hits.hits)) }
    } catch {
      return { supported: false }
    } finally {
      clearTimeout(timeout)
    }
  }
}

module.exports = { InvenioDetectOperation }
