// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

class ZenodoDetectOperation {
  constructor({ fetchImpl = globalThis.fetch, timeoutMs = 15000 } = {}) {
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
  }

  async execute(input) {
    const baseUrl = normalizeBaseUrl(input?.baseUrl)
    if (!baseUrl || typeof this.fetchImpl !== 'function') return { supported: false }
    // A generic website can return a SPA page (200) or deny all unknown paths
    // (401/403). Neither identifies Zenodo. Until custom installations have a
    // reliable signature, detect only the public Zenodo services; other hosts
    // can still be configured manually.
    if (!['zenodo.org', 'www.zenodo.org', 'sandbox.zenodo.org'].includes(new URL(baseUrl).hostname.toLowerCase())) {
      return { supported: false }
    }

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const response = await this.fetchImpl(`${baseUrl}/api/deposit/depositions`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        redirect: 'follow',
        signal: controller.signal,
      })
      const contentType = response.headers?.get('content-type') || ''
      return {
        // Status alone is insufficient, even on a known host: reject HTML
        // login/error pages instead of interpreting them as API responses.
        supported: [200, 401, 403].includes(response.status) &&
          /^application\/(?:[\w.-]+\+)?json(?:;|$)/i.test(contentType),
      }
    } catch {
      return { supported: false }
    } finally {
      clearTimeout(timeout)
    }
  }
}

function normalizeBaseUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return undefined
  try {
    const url = new URL(value.trim())
    if (!['http:', 'https:'].includes(url.protocol)) return undefined
    return value.trim().replace(/\/+$/, '').replace(/\/api$/i, '')
  } catch {
    return undefined
  }
}

module.exports = { ZenodoDetectOperation }
