// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { normalizeBaseUrl } = require('./invenio-client')

function invenioRecordId(value, baseUrl) {
  if (typeof value !== 'string' || !value.trim()) return undefined
  try {
    const url = new URL(value.trim())
    const base = new URL(normalizeBaseUrl(baseUrl))
    if (url.origin !== base.origin || url.username || url.password || url.search || url.hash) return undefined
    const prefix = base.pathname.replace(/\/+$/, '')
    const path = url.pathname.slice(prefix.length)
    if (prefix && !url.pathname.startsWith(`${prefix}/`)) return undefined
    const id = path.match(/^\/(?:records|uploads|api\/records)\/([A-Za-z0-9][A-Za-z0-9_-]*)\/?$/)?.[1]
    return id
  } catch { return undefined }
}

module.exports = { invenioRecordId }
