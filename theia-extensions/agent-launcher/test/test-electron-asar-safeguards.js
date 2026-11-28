const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Readable, Writable } = require('node:stream')
const test = require('node:test')
const {
  EXPECTED_VERSIONS,
  applyDiskFlushPatch,
  applyQueuePatch,
  applyLookupPatch,
  resolveTargets,
  patches,
} = require('../../../scripts/harden-electron-asar')

const repoRoot = path.join(__dirname, '..', '..', '..')
const patchScript = path.join(repoRoot, 'scripts', 'harden-electron-asar.js')

/**
 * The repository install is patched by postinstall, so every test below
 * rebuilds pristine upstream sources by reversing exactly what the
 * patch script writes; when the patches change, these reversals must
 * be updated together with them. Each reversal is proven exact by
 * re-applying the patch and comparing against the installed bytes.
 */
function installedSources() {
  const targets = resolveTargets(repoRoot)
  return {
    targets,
    disk: fs.readFileSync(targets.disk, 'utf8'),
    asar: fs.readFileSync(targets.asar, 'utf8'),
    asarUtil: fs.readFileSync(targets.asarUtil, 'utf8'),
  }
}

function pristineDisk(patched) {
  return patched.replaceAll(patches.diskFlushReplacement, patches.diskFlushAnchor)
}

function pristineAsar(patched) {
  return patched
    .replace(
      `${patches.queueDeclaration}\n${patches.queueCursor}`,
      patches.queueDeclaration,
    )
    .replaceAll(patches.queueIndexed, patches.queueShift)
}

function pristineAsarUtil(patched) {
  const isUnpackedDeclaration = '                const isUnpacked = (dir) => {'
  return patched
    .replace(patches.lookupReplacement, patches.lookupAnchor)
    .replace(isUnpackedDeclaration, `${patches.lookupPerFile}${isUnpackedDeclaration}`)
    .replace(patches.lookupParentReplacement, patches.lookupParentOriginal)
}

// Interpose a deterministic write delay before @electron/asar loads, so
// the flush test can prove whether createPackageFromStreams settles
// before or after the archive bytes reach the disk. The generous
// highWaterMark keeps pipe() from applying backpressure, which is what
// lets the read streams end while writes are still pending — the exact
// window in which an unguarded streamFilesystem resolved early.
const WRITE_DELAY_MS = 60
const realCreateWriteStream = fs.createWriteStream
const createdWriteStreams = []
fs.createWriteStream = function delayedCreateWriteStream(file, options) {
  const real = realCreateWriteStream(file, options)
  const delayed = new Writable({
    highWaterMark: 64 * 1024 * 1024,
    decodeStrings: false,
    write(chunk, encoding, callback) {
      setTimeout(() => real.write(chunk, encoding, callback), WRITE_DELAY_MS)
    },
    final(callback) {
      real.end(callback)
    },
  })
  real.on('error', (error) => delayed.destroy(error))
  createdWriteStreams.push(delayed)
  return delayed
}

const installedAsar = require(
  path.join(repoRoot, 'node_modules', '@electron/asar', 'lib', 'asar.js'),
)

/**
 * Stages a loadable copy of an installed package with `overwrites`
 * applied, next to a node_modules symlink into the repository install
 * so bare requires (minimatch, builder-util, ...) still resolve. The
 * staged files are distinct module instances from the installed ones.
 */
function stagePackage(packagePath, overwrites) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-asar-safeguard-'))
  fs.writeFileSync(path.join(root, 'package.json'), '{"private":true}')
  fs.symlinkSync(
    path.join(repoRoot, 'node_modules'),
    path.join(root, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  const staged = path.join(root, 'staged')
  fs.cpSync(packagePath, staged, { recursive: true })
  for (const [relativePath, content] of Object.entries(overwrites)) {
    const target = path.join(staged, relativePath)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
  }
  return { root, staged }
}

/** A stream generator that pushes `content` as one chunk, twice. */
function singleChunkStream(content) {
  return () =>
    new Readable({
      read() {
        this.push(content)
        this.push(null)
      },
    })
}

test('the patch script round-trips the installed sources and stays idempotent', () => {
  const installed = installedSources()
  const pristine = {
    disk: pristineDisk(installed.disk),
    asar: pristineAsar(installed.asar),
    asarUtil: pristineAsarUtil(installed.asarUtil),
  }
  // The reversals really rebuild the patched install byte for byte.
  assert.equal(applyDiskFlushPatch(pristine.disk), installed.disk)
  assert.equal(applyQueuePatch(pristine.asar), installed.asar)
  assert.equal(applyLookupPatch(pristine.asarUtil), installed.asarUtil)
  // And applying twice changes nothing.
  assert.equal(applyDiskFlushPatch(installed.disk), installed.disk)
  assert.equal(applyQueuePatch(installed.asar), installed.asar)
  assert.equal(applyLookupPatch(installed.asarUtil), installed.asarUtil)
  // The installed dependencies are the pinned versions the guards expect.
  assert.equal(
    JSON.parse(
      fs.readFileSync(
        path.join(path.dirname(installed.targets.disk), '..', 'package.json'),
        'utf8',
      ),
    ).version,
    EXPECTED_VERSIONS['@electron/asar'],
  )
})

test('the patch script refuses drifted upstream code without writing', () => {
  const installed = installedSources()
  const driftedDisk = pristineDisk(installed.disk).replace(
    '    return out.end();\n}\nfunction readArchiveHeaderSync',
    '    return out.close();\n}\nfunction readArchiveHeaderSync',
  )
  assert.throws(() => applyDiskFlushPatch(driftedDisk), /stream finalization changed/)
  const corruptedDisk = installed.disk.replace(
    'out.once("error", reject);',
    'out.once("err", reject);',
  )
  assert.throws(() => applyDiskFlushPatch(corruptedDisk), /stream finalization changed/)
  const driftedQueue = pristineAsar(installed.asar).replace(
    'streamQueue.shift()',
    'streamQueue.shiftX()',
  )
  assert.throws(() => applyQueuePatch(driftedQueue), /stream queue changed/)
  const driftedLookup = pristineAsarUtil(installed.asarUtil).replace(
    'const results = [];',
    'const results2 = [];',
  )
  assert.throws(() => applyLookupPatch(driftedLookup), /unpacked lookup changed/)
})

test('the version guard fails closed on dependency drift', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-asar-safeguard-'))
  try {
    for (const name of Object.keys(EXPECTED_VERSIONS)) {
      const staged = path.join(root, 'node_modules', name)
      fs.mkdirSync(path.dirname(staged), { recursive: true })
      fs.cpSync(path.join(repoRoot, 'node_modules', name), staged, {
        recursive: true,
      })
      const manifest = path.join(staged, 'package.json')
      const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8'))
      fs.writeFileSync(
        manifest,
        JSON.stringify({ ...parsed, version: `${parsed.version}-drifted` }),
      )
    }
    assert.throws(() => resolveTargets(root), /pinned to/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('createPackageFromStreams settles only after the archive is complete', async () => {
  const installed = installedSources()
  const contents = Array.from({ length: 3 }, (_, index) =>
    Buffer.alloc(256 * 1024 + index, 0x42 + index),
  )
  const streams = contents.map((content, index) => ({
    type: 'file',
    path: `large-${index}.bin`,
    unpacked: false,
    stat: { mode: 0o100644, size: content.length },
    streamGenerator: singleChunkStream(content),
  }))
  const expectedSize = (archive) => {
    const { headerSize } = installedAsar.getRawHeader(archive)
    return 8 + headerSize + contents.reduce((sum, c) => sum + c.length, 0)
  }

  // The patched install must be complete the moment it resolves.
  const output = path.join(os.tmpdir(), `rockit-asar-flush-fixed-${process.pid}.asar`)
  try {
    await installedAsar.createPackageFromStreams(output, streams)
    assert.equal(
      fs.statSync(output).size,
      expectedSize(output),
      'archive must be complete when packaging resolves',
    )
    assert.ok(
      installedAsar.extractFile(output, 'large-1.bin').equals(contents[1]),
      'completed archive must read back its contents',
    )
  } finally {
    fs.rmSync(output, { force: true })
    fs.rmSync(`${output}.unpacked`, { recursive: true, force: true })
  }

  // The unpatched stream finalization must still settle early in this
  // setup — the canary proving the test detects the original bug.
  const staged = stagePackage(path.join(repoRoot, 'node_modules', '@electron/asar'), {
    'lib/disk.js': pristineDisk(installed.disk),
  })
  try {
    const pristineAsarModule = require(path.join(staged.staged, 'lib', 'asar.js'))
    const canary = path.join(os.tmpdir(), `rockit-asar-flush-buggy-${process.pid}.asar`)
    const settled = await pristineAsarModule.createPackageFromStreams(canary, streams)
    assert.ok(
      fs.statSync(canary).size < expectedSize(canary),
      'canary must reproduce the premature completion',
    )
    // Let the delayed writes drain so the test leaves no timers behind.
    await new Promise((resolve, reject) => {
      settled.once('finish', resolve)
      settled.once('error', reject)
    })
    assert.equal(fs.statSync(canary).size, expectedSize(canary))
    fs.rmSync(canary, { force: true })
    fs.rmSync(`${canary}.unpacked`, { recursive: true, force: true })
  } finally {
    fs.rmSync(staged.root, { recursive: true, force: true })
  }
})

test('the queue cursor produces byte-identical archives to shift()', async () => {
  const installed = installedSources()
  const entry = (name, content, unpacked = false) => ({
    type: 'file',
    path: name,
    unpacked,
    stat: { mode: 0o100644, size: Buffer.byteLength(content) },
    streamGenerator: singleChunkStream(Buffer.from(content)),
  })
  const streams = [
    { type: 'directory', path: 'lib', unpacked: false },
    entry('lib/a.txt', 'Hello 香'),
    entry('lib/b.txt', 'World'),
    { type: 'directory', path: 'vendor', unpacked: true },
    entry('vendor/native.bin', 'binary-data', true),
    entry('vendor/deep/c.bin', 'nested-unpacked', true),
  ]
  const staged = stagePackage(path.join(repoRoot, 'node_modules', '@electron/asar'), {
    'lib/asar.js': pristineAsar(installed.asar),
  })
  const shiftAsar = require(path.join(staged.staged, 'lib', 'asar.js'))
  try {
    const outputs = []
    for (const [label, module] of [
      ['cursor', installedAsar],
      ['shift', shiftAsar],
    ]) {
      const output = path.join(
        os.tmpdir(),
        `rockit-asar-queue-${label}-${process.pid}.asar`,
      )
      await module.createPackageFromStreams(output, streams)
      outputs.push(output)
    }
    const [cursorArchive, shiftArchive] = outputs.map((f) => fs.readFileSync(f))
    assert.ok(cursorArchive.equals(shiftArchive), 'archives must be byte-identical')
    assert.deepEqual(
      installedAsar.listPackage(outputs[0]),
      installedAsar.listPackage(outputs[1]),
    )
    // The unpacked side tree must match too.
    const unpackedFile = (file) =>
      fs.readFileSync(path.join(`${outputs[0]}.unpacked`, file))
    assert.equal(unpackedFile('vendor/native.bin').toString(), 'binary-data')
    assert.equal(unpackedFile('vendor/deep/c.bin').toString(), 'nested-unpacked')
    for (const output of outputs) {
      fs.rmSync(output, { force: true })
      fs.rmSync(`${output}.unpacked`, { recursive: true, force: true })
    }
  } finally {
    fs.rmSync(staged.root, { recursive: true, force: true })
  }
})

test('the hoisted unpacked lookup decides identically to the per-file closure', async () => {
  const installed = installedSources()
  const stat = (moduleRootPath, moduleName) => ({
    isFile: () => true,
    isSymbolicLink: () => false,
    moduleRootPath,
    moduleName,
    mode: 0o100644,
    size: 1,
  })
  // moduleRootPath values mirror what NodeModuleCopyHelper records:
  // destination-relative, occasionally non-normalized. native-stuff and
  // odd-stuff carry native code, so smartUnpack unpacks their trees.
  const files = [
    [
      '/virtual/src/node_modules/native-stuff/x.node',
      stat('node_modules/native-stuff', 'native-stuff'),
    ],
    [
      '/virtual/src/node_modules/native-stuff/deep/y.txt',
      stat('node_modules/native-stuff', 'native-stuff'),
    ],
    [
      '/virtual/src/node_modules/odd-stuff/w.so',
      stat('./node_modules/odd-stuff', 'odd-stuff'),
    ],
    ['/virtual/src/node_modules/plain/z.txt', stat('node_modules/plain', 'plain')],
    ['/virtual/src/lib/app.js', stat('lib', 'lib')],
  ]
  const fileSet = {
    src: '/virtual/src',
    destination: '/virtual/app',
    files: files.map(([file]) => file),
    metadata: new Map(files),
    transformedFiles: undefined,
  }
  const config = {
    resourcePath: '/virtual/resources',
    defaultDestination: '/virtual/app',
    options: { smartUnpack: true },
  }
  const run = (AsarPackager) => {
    const packager = new AsarPackager({}, config)
    // The untouched method does real path resolution; stub it so only
    // the patched lookup and directory walk run. isUnpacked is the
    // closure under test, created by processFileSets itself.
    packager.processFileOrSymlink = async ({ destination, isUnpacked }) => ({
      path: destination,
      unpacked: isUnpacked(destination),
      type: 'file',
    })
    return packager.processFileSets([fileSet])
  }
  const patched = await run(require(installed.targets.asarUtil).AsarPackager)
  const staged = stagePackage(path.join(repoRoot, 'node_modules', 'app-builder-lib'), {
    'out/asar/asarUtil.js': pristineAsarUtil(installed.asarUtil),
  })
  try {
    const pristine = await run(
      require(path.join(staged.staged, 'out', 'asar', 'asarUtil.js')).AsarPackager,
    )
    assert.deepEqual(patched, pristine)
  } finally {
    fs.rmSync(staged.root, { recursive: true, force: true })
  }
  // The shared decisions are also the ones release packaging needs.
  const byPath = new Map(patched.map((entry) => [entry.path, entry]))
  assert.equal(byPath.get('node_modules/native-stuff').unpacked, true)
  assert.equal(byPath.get('node_modules/native-stuff/x.node').unpacked, true)
  assert.equal(byPath.get('node_modules/native-stuff/deep/y.txt').unpacked, true)
  assert.equal(byPath.get('node_modules/odd-stuff/w.so').unpacked, true)
  assert.equal(byPath.get('node_modules/plain/z.txt').unpacked, false)
  assert.equal(byPath.get('lib/app.js').unpacked, false)
  assert.equal(byPath.get('node_modules').unpacked, false)
})

test('the CLI patches a standalone install and stays idempotent', () => {
  const installed = installedSources()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-asar-safeguard-'))
  try {
    for (const name of Object.keys(EXPECTED_VERSIONS)) {
      fs.cpSync(
        path.join(repoRoot, 'node_modules', name),
        path.join(root, 'node_modules', name),
        { recursive: true },
      )
    }
    // Rebuild pristine upstream sources inside the standalone install.
    fs.writeFileSync(
      path.join(root, 'node_modules', '@electron/asar', 'lib', 'disk.js'),
      pristineDisk(installed.disk),
    )
    fs.writeFileSync(
      path.join(root, 'node_modules', '@electron/asar', 'lib', 'asar.js'),
      pristineAsar(installed.asar),
    )
    fs.writeFileSync(
      path.join(root, 'node_modules', 'app-builder-lib', 'out', 'asar', 'asarUtil.js'),
      pristineAsarUtil(installed.asarUtil),
    )
    const cli = spawnSync(process.execPath, [patchScript, root], {
      encoding: 'utf8',
    })
    assert.equal(cli.status, 0, `stderr: ${cli.stderr}`)
    assert.match(cli.stdout, /ASAR safeguards applied to/)
    // The patched install must match the repository install byte for byte.
    assert.equal(
      fs.readFileSync(
        path.join(root, 'node_modules', '@electron/asar', 'lib', 'disk.js'),
        'utf8',
      ),
      installed.disk,
    )
    assert.equal(
      fs.readFileSync(
        path.join(root, 'node_modules', '@electron/asar', 'lib', 'asar.js'),
        'utf8',
      ),
      installed.asar,
    )
    assert.equal(
      fs.readFileSync(
        path.join(root, 'node_modules', 'app-builder-lib', 'out', 'asar', 'asarUtil.js'),
        'utf8',
      ),
      installed.asarUtil,
    )
    const again = spawnSync(process.execPath, [patchScript, root], {
      encoding: 'utf8',
    })
    assert.equal(again.status, 0, `stderr: ${again.stderr}`)
    assert.match(again.stdout, /already in place/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
