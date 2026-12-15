// Copyright (C) 2026 SZTAKI. SPDX-License-Identifier: Apache-2.0

const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { pipeline } = require('node:stream/promises')
const { ZipFile } = require('yazl')

/** Write a ZIP to disk, streaming payloads and enabling ZIP64 automatically when needed. */
async function createRohubZip({ files, directories, metadata, metadataPath }) {
  const temporaryDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), 'rockit-rohub-'))
  const zipPath = path.join(temporaryDirectory, 'ro-crate.zip')
  const cleanup = async () => {
    await fsp.rm(zipPath, { force: true })
    await fsp.rmdir(temporaryDirectory)
  }
  const zip = new ZipFile()
  zip.on('error', error => zip.outputStream.destroy(error))
  const writing = pipeline(zip.outputStream, fs.createWriteStream(zipPath, { flags: 'wx' }))
  // Observe early filesystem errors while metadata/files are being queued.
  writing.catch(() => undefined)
  try {
    for (const directory of directories) zip.addEmptyDirectory(`${directory}/`)
    const stat = await fsp.stat(metadataPath)
    zip.addBuffer(Buffer.from(`${JSON.stringify(metadata, null, 2)}\n`), 'ro-crate-metadata.json', { mtime: stat.mtime })
    for (const file of files) {
      if (file.entryPath !== 'ro-crate-metadata.json') zip.addFile(file.uri.fsPath, file.entryPath)
    }
    zip.end()
    await writing
    return { zipPath, cleanup }
  } catch (error) {
    zip.outputStream.destroy(error)
    await writing.catch(() => undefined)
    await cleanup()
    throw error
  }
}

module.exports = { createRohubZip }
