const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const {
  applyPatches,
  resolveCodexWrapper,
} = require('../../../scripts/hide-codex-console')

const repoRoot = path.join(__dirname, '..', '..', '..')
const patchScript = path.join(repoRoot, 'scripts', 'hide-codex-console.js')

// Platform facts mirrored from the Codex wrapper itself, so the behavioral
// checks below cover the triple and alias name of whatever machine runs them.
const TARGET_TRIPLE = {
  linux: { x64: 'x86_64-unknown-linux-musl', arm64: 'aarch64-unknown-linux-musl' },
  darwin: { x64: 'x86_64-apple-darwin', arm64: 'aarch64-apple-darwin' },
  win32: { x64: 'x86_64-pc-windows-msvc', arm64: 'aarch64-pc-windows-msvc' },
}[process.platform]?.[process.arch]
const PLATFORM_PACKAGE = {
  'x86_64-unknown-linux-musl': '@openai/codex-linux-x64',
  'aarch64-unknown-linux-musl': '@openai/codex-linux-arm64',
  'x86_64-apple-darwin': '@openai/codex-darwin-x64',
  'aarch64-apple-darwin': '@openai/codex-darwin-arm64',
  'x86_64-pc-windows-msvc': '@openai/codex-win32-x64',
  'aarch64-pc-windows-msvc': '@openai/codex-win32-arm64',
}[TARGET_TRIPLE]

/**
 * Rebuilds the pristine upstream wrapper from the repository install, which
 * postinstall may have patched already, so every run below exercises fresh
 * patch application. The reversals mirror exactly what the patch script
 * writes; when they drift, both files must be updated together.
 */
function pristineWrapper() {
  const wrapperPath = resolveCodexWrapper(repoRoot)
  const source = fs.readFileSync(wrapperPath, 'utf8')
  const reversed = source
    .replaceAll(
      '\n  const packagedCodexExecutable = findPackagedCodexExecutable();\n  if (packagedCodexExecutable) {\n    return packagedCodexExecutable;\n  }\n',
      '',
    )
    .replace(
      /\/\/ RocKIT packaging fallback:[\s\S]*?\n\n(?=function findCodexExecutable\(\) \{)/,
      '',
    )
    .replace('\n  windowsHide: true,\n});', '\n});')
  assert.doesNotMatch(
    reversed,
    /windowsHide|findPackagedCodexExecutable/,
    'reversal left patch traces',
  )
  return { wrapperPath, source: reversed }
}

/** Copies the wrapper plus its ESM package manifest into `packageRoot`. */
function stageWrapper(packageRoot, wrapperSource) {
  const repoCodexPackage = path.dirname(path.dirname(resolveCodexWrapper(repoRoot)))
  fs.mkdirSync(path.join(packageRoot, 'bin'), { recursive: true })
  fs.copyFileSync(
    path.join(repoCodexPackage, 'package.json'),
    path.join(packageRoot, 'package.json'),
  )
  fs.writeFileSync(path.join(packageRoot, 'bin', 'codex.js'), wrapperSource)
  return path.join(packageRoot, 'bin', 'codex.js')
}

/**
 * Stages a stand-in Codex binary at `binaryPath` that records its own
 * invocation path and arguments into a marker file, one per line. On POSIX
 * a tiny shell script reports `$0` exactly as the wrapper executed it; on
 * Windows a copy of the running Node executable runs `markerScript`, whose
 * `process.argv` carries the same information.
 */
function stageFakeBinary(binaryPath, markerScript) {
  fs.mkdirSync(path.dirname(binaryPath), { recursive: true })
  const markerFile = `${binaryPath}.marker`
  fs.writeFileSync(
    markerScript,
    `require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, process.argv.join('\\n'))`,
  )
  if (process.platform === 'win32') {
    fs.copyFileSync(process.execPath, binaryPath)
  } else {
    fs.writeFileSync(
      binaryPath,
      `#!/bin/sh\nprintf '%s\\n' "$0" "$@" > ${JSON.stringify(markerFile)}\n`,
    )
    fs.chmodSync(binaryPath, 0o755)
  }
  return markerFile
}

/** Reads the recorded invocation of a staged binary: [path, ...args]. */
function readMarker(markerFile) {
  return fs.readFileSync(markerFile, 'utf8').trim().split('\n')
}

// Verbatim patch shapes of the previous script version (80606bd0^): its
// packaged call sat AFTER the alias lookup and its helper carried an
// older candidate list. Mirrored exactly, like pristineWrapper() above,
// so the upgrade tests exercise the bytes real installs patched by that
// version carry; when the script's upgrade handling changes, this mirror
// must be updated together with it.
const legacyAnchor = 'function findCodexExecutable() {'
const legacyOriginalSpawn =
  'const child = spawn(binaryPath, process.argv.slice(2), {\n  stdio: "inherit",\n  env,\n});'
const legacyPatchedSpawn =
  'const child = spawn(binaryPath, process.argv.slice(2), {\n  stdio: "inherit",\n  env,\n  windowsHide: true,\n});'
const legacyOriginalLookup = `  const codexExecutable = path.join(
    vendorRoot,
    targetTriple,
    "bin",
    process.platform === "win32" ? "codex.exe" : "codex",
  );
  if (existsSync(codexExecutable)) {
    return codexExecutable;
  }
`
const legacyLookupCall = `
  const packagedCodexExecutable = findPackagedCodexExecutable();
  if (packagedCodexExecutable) {
    return packagedCodexExecutable;
  }
`
const legacyHelper = `// RocKIT packaging fallback: electron-builder re-homes the platform package
// (its real npm name is "@openai/codex") under the CLI package, so the
// "@openai/codex-<platform>" alias no longer resolves inside app.asar. The
// whole @openai/codex* tree is unpacked, so before giving up check the
// exact physical app.asar.unpacked locations relative to this file.
function findPackagedCodexExecutable() {
  const packageRoot = path.join(__dirname, "..");
  const archiveSegments = [
    path.sep + "app.asar" + path.sep,
    path.sep + "app.asar.unpacked" + path.sep,
  ];
  for (const archiveSegment of archiveSegments) {
    const archiveIndex = packageRoot.lastIndexOf(archiveSegment);
    if (archiveIndex === -1) {
      continue;
    }
    const physicalRoot =
      packageRoot.slice(0, archiveIndex) +
      path.sep +
      "app.asar.unpacked" +
      packageRoot.slice(archiveIndex + archiveSegment.length - path.sep.length);
    const binaryName = process.platform === "win32" ? "codex.exe" : "codex";
    const candidates = [
      path.join(
        physicalRoot,
        "node_modules",
        "@openai",
        "codex",
        "vendor",
        targetTriple,
        "bin",
        binaryName,
      ),
      path.join(
        physicalRoot,
        "..",
        "..",
        "@openai",
        platformPackage,
        "vendor",
        targetTriple,
        "bin",
        binaryName,
      ),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        return candidate;
      }
    }
    return null;
  }
  return null;
}`

/** Applies the 80606bd0^ patch set exactly as that script did. */
function legacyApplyPatches(source) {
  return source
    .replace(legacyOriginalSpawn, legacyPatchedSpawn)
    .replace(legacyOriginalLookup, `${legacyOriginalLookup}${legacyLookupCall}`)
    .replace(legacyAnchor, `${legacyHelper}\n\n${legacyAnchor}`)
}

test('the patch script applies both patches and stays idempotent', () => {
  const { source } = pristineWrapper()
  const patched = applyPatches(source)
  assert.match(patched, /windowsHide: true,/)
  assert.match(patched, /function findPackagedCodexExecutable\(\) \{/)
  assert.match(
    patched,
    /const packagedCodexExecutable = findPackagedCodexExecutable\(\);/,
  )
  // The packaged lookup must precede the alias lookup, or a resolvable
  // virtual app.asar path wins and execve later fails with ENOTDIR.
  assert.ok(
    patched.indexOf('const packagedCodexExecutable') < patched.indexOf('let vendorRoot;'),
    'packaged lookup must run before the alias lookup',
  )
  assert.equal(applyPatches(patched), patched, 'second application must change nothing')
})

test('the patch script refuses drifted upstream code without writing', () => {
  const { source } = pristineWrapper()
  const drifted = source.replace(
    'function findCodexExecutable() {',
    'function renamedLookup() {',
  )
  assert.throws(() => applyPatches(drifted), /executable lookup changed/)
  const driftedSpawn = source.replace('stdio: "inherit",', 'stdio: "pipe",')
  assert.throws(() => applyPatches(driftedSpawn), /spawn code changed/)
})

test('the patch script upgrades wrappers patched by the previous version', () => {
  const { source } = pristineWrapper()
  const legacyPatched = legacyApplyPatches(source)
  // The reconstruction really is the old format: one helper above the
  // lookup, its packaged call after the alias lookup, spawn patched.
  assert.equal(
    legacyPatched.split('function findPackagedCodexExecutable() {').length - 1,
    1,
  )
  assert.ok(
    legacyPatched.indexOf('const packagedCodexExecutable') >
      legacyPatched.indexOf('let vendorRoot;'),
    'legacy packaged call must sit after the alias lookup',
  )
  // Upgrading must yield exactly what a fresh install gets. In
  // particular never a second top-level findPackagedCodexExecutable
  // declaration — the wrapper is an ES module, where that is a
  // SyntaxError — nor a leftover legacy call site.
  const upgraded = applyPatches(legacyPatched)
  assert.equal(upgraded, applyPatches(source))
  assert.equal(
    upgraded.split('function findPackagedCodexExecutable() {').length - 1,
    1,
    'upgrade must not leave a second helper declaration',
  )
  assert.equal(
    upgraded.split('const packagedCodexExecutable = findPackagedCodexExecutable();')
      .length - 1,
    1,
    'upgrade must not leave a second packaged call',
  )
  assert.ok(
    upgraded.indexOf('const packagedCodexExecutable') <
      upgraded.indexOf('let vendorRoot;'),
    'upgraded packaged lookup must run before the alias lookup',
  )
  assert.ok(
    !upgraded.includes('@openai",\n        platformPackage,'),
    'old helper text must be gone',
  )
  // Rerunning on the upgraded wrapper must change nothing.
  assert.equal(applyPatches(upgraded), upgraded, 'second application must change nothing')
})

test('the patch script rejects drifted legacy insertions before adding ESM declarations', () => {
  const { source } = pristineWrapper()
  const legacyPatched = legacyApplyPatches(source)
  const changedHelper = legacyPatched.replace(
    '// RocKIT packaging fallback: electron-builder re-homes the platform package',
    '// RocKIT packaging fallback: modified local comment',
  )
  assert.throws(() => applyPatches(changedHelper), /packaged lookup changed/)
  const changedCall = legacyPatched.replace(
    'const packagedCodexExecutable = findPackagedCodexExecutable();',
    'const packagedCodexExecutable  = findPackagedCodexExecutable();',
  )
  assert.throws(() => applyPatches(changedCall), /packaged lookup changed/)
  const freshPatched = applyPatches(source)
  const mixedFormat = freshPatched.replace(
    legacyAnchor,
    `${legacyHelper.replace('electron-builder re-homes', 'locally modified packaging re-homes')}\n\n${legacyAnchor}`,
  )
  assert.throws(() => applyPatches(mixedFormat), /packaged lookup changed/)
  const whitespaceHelper = freshPatched.replace(
    legacyAnchor,
    `function findPackagedCodexExecutable () { return null; }\n\n${legacyAnchor}`,
  )
  assert.throws(() => applyPatches(whitespaceHelper), /packaged lookup changed/)
  const alternateLocal = freshPatched.replace(
    legacyAnchor,
    `${legacyAnchor}\n  let packagedCodexExecutable;`,
  )
  assert.throws(() => applyPatches(alternateLocal), /packaged lookup changed/)
})

test(
  'patched wrapper launches the binary electron-builder nests under the CLI package',
  { skip: !TARGET_TRIPLE && 'unsupported platform' },
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-hide-codex-'))
    try {
      const { source } = pristineWrapper()
      const patched = applyPatches(source)
      // The archive-relative position of the CLI package inside app.asar;
      // a plain directory stands in for the archive because the fallback
      // only needs the path shape, and the alias must stay unresolvable.
      const resources = path.join(root, 'resources')
      const asarPackage = path.join(
        resources,
        'app.asar',
        'node_modules',
        '@openai',
        'codex',
      )
      const wrapperPath = stageWrapper(asarPackage, patched)
      // The platform package re-homed under its real npm name, unpacked.
      const nestedBinary = path.join(
        resources,
        'app.asar.unpacked',
        'node_modules',
        '@openai',
        'codex',
        'node_modules',
        '@openai',
        'codex',
        'vendor',
        TARGET_TRIPLE,
        'bin',
        process.platform === 'win32' ? 'codex.exe' : 'codex',
      )
      const markerFile = stageFakeBinary(nestedBinary, path.join(root, 'marker.cjs'))
      const markerScript = path.join(root, 'marker.cjs')
      const result = spawnSync(process.execPath, [wrapperPath, markerScript, 'probe'], {
        encoding: 'utf8',
        timeout: 30000,
      })
      assert.equal(result.status, 0, `stderr: ${result.stderr}`)
      assert.deepEqual(readMarker(markerFile), [nestedBinary, markerScript, 'probe'])

      // The pristine wrapper must still fail in the very same layout, proving
      // the layout reproduces the packaged breakage the patch fixes.
      const pristinePath = stageWrapper(
        path.join(root, 'pristine', 'app.asar', 'node_modules', '@openai', 'codex'),
        source,
      )
      const broken = spawnSync(process.execPath, [pristinePath, markerScript, 'probe'], {
        encoding: 'utf8',
        timeout: 30000,
      })
      assert.notEqual(broken.status, 0)
      assert.match(broken.stderr, /Missing optional dependency/)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  },
)

test(
  'patched wrapper prefers the physical unpacked binary over the resolvable virtual alias path',
  { skip: !TARGET_TRIPLE && 'unsupported platform' },
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-hide-codex-'))
    try {
      const { source } = pristineWrapper()
      const patched = applyPatches(source)
      // A plain directory stands in for the virtual archive: the alias
      // package and its binary live inside it, so the wrapper's
      // require.resolve and existsSync both succeed on the app.asar path —
      // exactly what Electron's asar layer reports inside the packaged
      // app, where that path cannot actually be executed (ENOTDIR).
      const resources = path.join(root, 'resources')
      const asarModules = path.join(resources, 'app.asar', 'node_modules')
      const wrapperPath = stageWrapper(path.join(asarModules, '@openai', 'codex'), source)
      const aliasPackage = path.join(asarModules, PLATFORM_PACKAGE)
      fs.mkdirSync(aliasPackage, { recursive: true })
      fs.writeFileSync(
        path.join(aliasPackage, 'package.json'),
        '{"name":"@openai/codex","type":"module"}',
      )
      const binaryName = process.platform === 'win32' ? 'codex.exe' : 'codex'
      const virtualBinary = path.join(
        aliasPackage,
        'vendor',
        TARGET_TRIPLE,
        'bin',
        binaryName,
      )
      // The binary electron-builder unpacks next to the archive, under the
      // platform package's alias name.
      const physicalBinary = path.join(
        resources,
        'app.asar.unpacked',
        'node_modules',
        PLATFORM_PACKAGE,
        'vendor',
        TARGET_TRIPLE,
        'bin',
        binaryName,
      )
      const virtualProbe = path.join(root, 'virtual-probe.cjs')
      const physicalProbe = path.join(root, 'physical-probe.cjs')
      const virtualMarker = stageFakeBinary(virtualBinary, virtualProbe)
      const physicalMarker = stageFakeBinary(physicalBinary, physicalProbe)

      // The pristine wrapper launches the virtual archive path — the very
      // resolution that dies with ENOTDIR once app.asar is a real archive.
      const broken = spawnSync(process.execPath, [wrapperPath, virtualProbe, 'probe'], {
        encoding: 'utf8',
        timeout: 30000,
      })
      assert.equal(broken.status, 0, `stderr: ${broken.stderr}`)
      assert.deepEqual(readMarker(virtualMarker), [virtualBinary, virtualProbe, 'probe'])

      // The patched wrapper must prefer the physical app.asar.unpacked
      // binary over the virtual path the alias lookup would return.
      fs.rmSync(virtualMarker)
      fs.writeFileSync(wrapperPath, patched)
      const fixed = spawnSync(process.execPath, [wrapperPath, physicalProbe, 'probe'], {
        encoding: 'utf8',
        timeout: 30000,
      })
      assert.equal(fixed.status, 0, `stderr: ${fixed.stderr}`)
      assert.deepEqual(readMarker(physicalMarker), [
        physicalBinary,
        physicalProbe,
        'probe',
      ])
      assert.ok(!fs.existsSync(virtualMarker), 'virtual binary must not run')
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  },
)

test(
  'patched wrapper keeps resolving the standard dev alias path',
  { skip: !TARGET_TRIPLE && 'unsupported platform' },
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-hide-codex-'))
    try {
      const patched = applyPatches(pristineWrapper().source)
      const devModules = path.join(root, 'dev', 'node_modules')
      const wrapperPath = stageWrapper(path.join(devModules, '@openai', 'codex'), patched)
      const aliasPackage = path.join(devModules, PLATFORM_PACKAGE)
      // The alias package manifest is what the wrapper's require.resolve finds.
      fs.mkdirSync(aliasPackage, { recursive: true })
      fs.writeFileSync(
        path.join(aliasPackage, 'package.json'),
        '{"name":"@openai/codex","type":"module"}',
      )
      const aliasBinary = path.join(
        aliasPackage,
        'vendor',
        TARGET_TRIPLE,
        'bin',
        process.platform === 'win32' ? 'codex.exe' : 'codex',
      )
      const markerFile = stageFakeBinary(aliasBinary, path.join(root, 'marker.cjs'))
      const markerScript = path.join(root, 'marker.cjs')
      const result = spawnSync(process.execPath, [wrapperPath, markerScript, 'probe'], {
        encoding: 'utf8',
        timeout: 30000,
      })
      assert.equal(result.status, 0, `stderr: ${result.stderr}`)
      assert.deepEqual(readMarker(markerFile), [aliasBinary, markerScript, 'probe'])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  },
)

test(
  'the CLI patches a standalone install from its project root',
  { skip: !TARGET_TRIPLE && 'unsupported platform' },
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-hide-codex-'))
    try {
      const { source } = pristineWrapper()
      // A minimal install the script can resolve the adapter from.
      const adapterDist = path.join(
        root,
        'node_modules',
        '@agentclientprotocol',
        'codex-acp',
        'dist',
      )
      fs.mkdirSync(adapterDist, { recursive: true })
      fs.writeFileSync(path.join(adapterDist, 'index.js'), '')
      const wrapperPath = stageWrapper(
        path.join(root, 'node_modules', '@openai', 'codex'),
        source,
      )
      const cli = spawnSync(process.execPath, [patchScript, root], { encoding: 'utf8' })
      assert.equal(cli.status, 0, `stderr: ${cli.stderr}`)
      const patched = fs.readFileSync(wrapperPath, 'utf8')
      assert.match(patched, /windowsHide: true,/)
      assert.match(patched, /findPackagedCodexExecutable/)
      // A second run must leave the patched install byte-identical.
      const again = spawnSync(process.execPath, [patchScript, root], { encoding: 'utf8' })
      assert.equal(again.status, 0, `stderr: ${again.stderr}`)
      assert.equal(fs.readFileSync(wrapperPath, 'utf8'), patched)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  },
)

test(
  'the CLI upgrades a standalone install patched by the previous version',
  { skip: !TARGET_TRIPLE && 'unsupported platform' },
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-hide-codex-'))
    try {
      const { source } = pristineWrapper()
      // A minimal install the script can resolve the adapter from,
      // carrying a wrapper the previous script version already patched.
      const adapterDist = path.join(
        root,
        'node_modules',
        '@agentclientprotocol',
        'codex-acp',
        'dist',
      )
      fs.mkdirSync(adapterDist, { recursive: true })
      fs.writeFileSync(path.join(adapterDist, 'index.js'), '')
      const wrapperPath = stageWrapper(
        path.join(root, 'node_modules', '@openai', 'codex'),
        legacyApplyPatches(source),
      )
      const cli = spawnSync(process.execPath, [patchScript, root], { encoding: 'utf8' })
      assert.equal(cli.status, 0, `stderr: ${cli.stderr}`)
      // The upgraded install must match a fresh patch byte for byte.
      const upgraded = fs.readFileSync(wrapperPath, 'utf8')
      assert.equal(upgraded, applyPatches(source))
      // A second run must leave the upgraded install byte-identical.
      const again = spawnSync(process.execPath, [patchScript, root], { encoding: 'utf8' })
      assert.equal(again.status, 0, `stderr: ${again.stderr}`)
      assert.equal(fs.readFileSync(wrapperPath, 'utf8'), upgraded)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  },
)

test(
  'upgraded wrapper stays valid ESM and launches the physical unpacked binary',
  { skip: !TARGET_TRIPLE && 'unsupported platform' },
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-hide-codex-'))
    try {
      const { source } = pristineWrapper()
      const upgraded = applyPatches(legacyApplyPatches(source))
      // The packaged layout from the alias-preference test: the alias
      // resolves to a virtual app.asar binary, while electron-builder
      // unpacked the real one next to the archive.
      const resources = path.join(root, 'resources')
      const asarModules = path.join(resources, 'app.asar', 'node_modules')
      const wrapperPath = stageWrapper(
        path.join(asarModules, '@openai', 'codex'),
        upgraded,
      )
      const aliasPackage = path.join(asarModules, PLATFORM_PACKAGE)
      fs.mkdirSync(aliasPackage, { recursive: true })
      fs.writeFileSync(
        path.join(aliasPackage, 'package.json'),
        '{"name":"@openai/codex","type":"module"}',
      )
      const binaryName = process.platform === 'win32' ? 'codex.exe' : 'codex'
      const virtualBinary = path.join(
        aliasPackage,
        'vendor',
        TARGET_TRIPLE,
        'bin',
        binaryName,
      )
      const physicalBinary = path.join(
        resources,
        'app.asar.unpacked',
        'node_modules',
        PLATFORM_PACKAGE,
        'vendor',
        TARGET_TRIPLE,
        'bin',
        binaryName,
      )
      const virtualProbe = path.join(root, 'virtual-probe.cjs')
      const physicalProbe = path.join(root, 'physical-probe.cjs')
      const virtualMarker = stageFakeBinary(virtualBinary, virtualProbe)
      const physicalMarker = stageFakeBinary(physicalBinary, physicalProbe)
      const result = spawnSync(process.execPath, [wrapperPath, physicalProbe, 'probe'], {
        encoding: 'utf8',
        timeout: 30000,
      })
      assert.equal(result.status, 0, `stderr: ${result.stderr}`)
      assert.deepEqual(readMarker(physicalMarker), [
        physicalBinary,
        physicalProbe,
        'probe',
      ])
      assert.ok(!fs.existsSync(virtualMarker), 'virtual binary must not run')
      // The upgraded wrapper must still parse as the ES module it is:
      // node --check honors the staged package.json ("type": "module")
      // and rejects duplicate top-level declarations there.
      const check = spawnSync(process.execPath, ['--check', wrapperPath], {
        encoding: 'utf8',
      })
      assert.equal(check.status, 0, `stderr: ${check.stderr}`)
      // Canary for that check: the failure mode this regression test
      // guards against — the legacy helper surviving an upgrade next to
      // the new one — is a SyntaxError under the very same ESM check.
      const duplicateWrapperPath = stageWrapper(
        path.join(root, 'duplicate', 'node_modules', '@openai', 'codex'),
        upgraded.replace(
          'function findCodexExecutable() {',
          `${legacyHelper}\n\nfunction findCodexExecutable() {`,
        ),
      )
      const rejected = spawnSync(process.execPath, ['--check', duplicateWrapperPath], {
        encoding: 'utf8',
      })
      assert.notEqual(rejected.status, 0)
      assert.match(
        rejected.stderr,
        /Identifier 'findPackagedCodexExecutable' has already been declared/,
      )
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  },
)
