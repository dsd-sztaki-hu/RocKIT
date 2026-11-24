// Copyright (C) 2026 SZTAKI. SPDX-License-Identifier: Apache-2.0
const { createHash } = require('node:crypto')
const { createReadStream } = require('node:fs')
async function hashFile(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}
async function captureFileState(files) {
  const state = { version: 2, files: Object.create(null) }
  for (const file of files) {
    if (['ro-crate-metadata.json', 'ro-crate-preview.html'].includes(file.entryPath)) continue
    state.files[file.entryPath] = { sha256: await hashFile(file.uri.fsPath) }
  }
  return state
}
function validFileState(value) {
  return [1, 2].includes(value?.version) && value.files && typeof value.files === 'object' && !Array.isArray(value.files) &&
    Object.values(value.files).every(v => typeof v?.sha256 === 'string' && /^[a-f0-9]{64}$/.test(v.sha256))
}
module.exports = { hashFile, captureFileState, validFileState }
