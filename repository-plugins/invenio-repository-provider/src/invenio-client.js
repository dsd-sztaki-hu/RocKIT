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

  createDraft(metadata, access) {
    return this.request('/api/records', 'POST', {
      body: JSON.stringify({ metadata, files: { enabled: true }, ...(access ? { access } : {}) }),
      contentType: 'application/json',
    })
  }

  async listResourceTypes() {
    const resourceTypes = []
    let page = 1
    while (true) {
      const payload = await this.request(`/api/vocabularies/resourcetypes?size=100&page=${page}`, 'GET')
      if (!payload || !Array.isArray(payload.hits?.hits)) {
        throw new Error('The InvenioRDM repository did not return a resource type vocabulary.')
      }
      resourceTypes.push(...payload.hits.hits)
      if (!payload.links?.next || (Number.isFinite(payload.hits.total) && resourceTypes.length >= payload.hits.total)) {
        return resourceTypes
      }
      page += 1
    }
  }

  startFileUpload(recordId, filename) {
    return this.request(`/api/records/${encodeURIComponent(recordId)}/draft/files`, 'POST', {
      body: JSON.stringify([{ key: filename }]),
      contentType: 'application/json',
    })
  }

  uploadFileContent(recordId, filename, content) {
    return this.request(`/api/records/${encodeURIComponent(recordId)}/draft/files/${encodeURIComponent(filename)}/content`, 'PUT', {
      body: content,
      contentType: 'application/octet-stream',
    })
  }

  commitFileUpload(recordId, filename) {
    return this.request(`/api/records/${encodeURIComponent(recordId)}/draft/files/${encodeURIComponent(filename)}/commit`, 'POST')
  }

  getDraft(recordId) {
    return this.request(`/api/records/${encodeURIComponent(recordId)}/draft`, 'GET')
  }

  getRecord(recordId) {
    return this.request(`/api/records/${encodeURIComponent(recordId)}`, 'GET')
  }

  listRecordFiles(recordId) {
    return this.request(`/api/records/${encodeURIComponent(recordId)}/files`, 'GET')
  }

  async downloadFileContent(recordId, filename, published = false) {
    const path = `/api/records/${encodeURIComponent(recordId)}/${published ? '' : 'draft/'}files/${encodeURIComponent(filename)}/content`
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${this.token}` },
        redirect: 'error',
        signal: controller.signal,
      })
      if (!response.ok) {
        throw new Error(`InvenioRDM GET ${path} failed (HTTP ${response.status}).`)
      }
      return new Uint8Array(await response.arrayBuffer())
    } finally {
      clearTimeout(timeout)
    }
  }

  updateDraft(recordId, payload) {
    return this.request(`/api/records/${encodeURIComponent(recordId)}/draft`, 'PUT', {
      body: JSON.stringify(payload),
      contentType: 'application/json',
    })
  }

  listDraftFiles(recordId) {
    return this.request(`/api/records/${encodeURIComponent(recordId)}/draft/files`, 'GET')
  }

  deleteDraftFile(recordId, filename) {
    return this.request(`/api/records/${encodeURIComponent(recordId)}/draft/files/${encodeURIComponent(filename)}`, 'DELETE')
  }

  async hasPublishedRecord(recordId) {
    const record = await this.request(`/api/records/${encodeURIComponent(recordId)}`, 'GET', {
      allowNotFound: true,
    })
    return record !== undefined
  }

  deleteDraft(recordId) {
    return this.request(`/api/records/${encodeURIComponent(recordId)}/draft`, 'DELETE')
  }

  async request(path, method, { body, contentType, allowNotFound = false } = {}) {
    const url = `${this.baseUrl}${path}`
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const response = await this.fetchImpl(url, {
        method,
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${this.token}`,
          ...(contentType ? { 'content-type': contentType } : {}),
        },
        ...(body === undefined ? {} : { body }),
        redirect: 'error',
        signal: controller.signal,
      })
      const raw = await response.text()
      let payload
      try { payload = raw ? JSON.parse(raw) : {} } catch { payload = raw }
      if (allowNotFound && response.status === 404) return undefined
      if (!response.ok) {
        const detail = payload && typeof payload === 'object'
          ? payload.errors?.map(error => `${error.field}: ${error.messages?.join(', ')}`).join('; ') || payload.message
          : undefined
        throw new Error(`InvenioRDM ${method} ${path} failed (HTTP ${response.status})${detail ? `: ${detail}` : '.'}`)
      }
      return payload
    } finally {
      clearTimeout(timeout)
    }
  }
}

module.exports = { InvenioClient, normalizeBaseUrl }
