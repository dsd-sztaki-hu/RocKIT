// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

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
  constructor({ baseUrl, fetchImpl = globalThis.fetch, timeoutMs = 120000 }) {
    if (typeof fetchImpl !== 'function') {
      throw new Error('A fetch implementation is required.')
    }
    this.baseUrl = normalizeApiBaseUrl(baseUrl)
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
  }

  whoAmI(accessToken) {
    return this.requestJson(
      'users/whoami/',
      {
        method: 'GET',
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${requireText(accessToken, 'An ROHub access token is required.')}`,
        },
      },
      'ROHub connection validation failed',
    )
  }

  async requestJson(path, init, errorPrefix) {
    const url = new URL(path, this.baseUrl).toString()
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs)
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

function normalizeApiBaseUrl(value) {
  const text = requireText(value, 'An ROHub base URL is required.')
  const parsed = new URL(text)
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('The ROHub base URL must use HTTP or HTTPS.')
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

module.exports = { RohubApiError, RohubClient, normalizeApiBaseUrl }
