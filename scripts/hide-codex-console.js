#!/usr/bin/env node

// The bundled Codex CLI starts codex.exe from a Node wrapper. On Windows,
// child_process.spawn creates a visible console unless windowsHide is set.
// Keep this narrow patch until @openai/codex applies the option upstream.
//
// The same wrapper resolves its platform binary through the
// "@openai/codex-<platform>" npm alias. Inside the packaged app that alias
// still resolves, but to a virtual app.asar path: Electron's asar layer
// lets existsSync accept the path (reads redirect into the archive), while
// process.execve and spawn cannot execute through the archive file and die
// with ENOTDIR. The second patch below therefore prefers the physical
// app.asar.unpacked binary over anything the alias lookup can return, and
// teaches the wrapper the exact package-relative unpacked locations for
// both layouts electron-builder produces. Dev installs match no archive
// segment, keep resolving through the standard alias path, and are
// unaffected.
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')

const originalSpawn =
  'const child = spawn(binaryPath, process.argv.slice(2), {\n  stdio: "inherit",\n  env,\n});'
const patchedSpawn =
  'const child = spawn(binaryPath, process.argv.slice(2), {\n  stdio: "inherit",\n  env,\n  windowsHide: true,\n});'

const originalLookup = `  const codexExecutable = path.join(
    vendorRoot,
    targetTriple,
    "bin",
    process.platform === "win32" ? "codex.exe" : "codex",
  );
  if (existsSync(codexExecutable)) {
    return codexExecutable;
  }
`

const lookupAnchor = 'function findCodexExecutable() {'

// The packaged lookup must run before the alias lookup: inside a packaged
// app the alias resolves to a virtual app.asar path that existsSync
// accepts (Electron redirects fs calls into the archive) but execve and
// spawn cannot execute, failing with ENOTDIR. Preferring the physical
// app.asar.unpacked binary fixes the packaged app; dev installs match no
// archive segment and keep the standard alias resolution untouched.
const patchedLookup = `${lookupAnchor}
  const packagedCodexExecutable = findPackagedCodexExecutable();
  if (packagedCodexExecutable) {
    return packagedCodexExecutable;
  }
`

const packagedLookupHelper = `// RocKIT packaging fallback: the platform package is an npm alias
// ("@openai/codex-<platform>" for the real package "@openai/codex"), and
// electron-builder unpacks the whole @openai/codex* tree next to the
// archive. This must be consulted before the alias lookup above, because
// that lookup returns a virtual app.asar path inside the packaged app:
// existsSync accepts it, but execve cannot execute through the archive
// file. Check the exact physical app.asar.unpacked locations relative to
// this file: the platform package nested under the CLI package under its
// real npm name, or as a sibling under its alias name.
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

/**
 * Applies both patches to the pinned Codex wrapper source. Pure string
 * transformation: returns the input unchanged when every patch is already
 * present, and throws when the pinned upstream code drifted.
 */
function applyPatches(source) {
  let patched = source
  if (!patched.includes(patchedSpawn)) {
    if (!patched.includes(originalSpawn)) {
      throw new Error('Codex CLI spawn code changed; review the Windows console patch.')
    }
    patched = patched.replace(originalSpawn, patchedSpawn)
  }
  if (!patched.includes(patchedLookup)) {
    if (!patched.includes(originalLookup) || !patched.includes(lookupAnchor)) {
      throw new Error(
        'Codex CLI executable lookup changed; review the packaged binary patch.',
      )
    }
    patched = patched
      .replace(lookupAnchor, patchedLookup)
      .replace(lookupAnchor, `${packagedLookupHelper}\n\n${lookupAnchor}`)
  }
  return patched
}

/** Resolves the pinned Codex wrapper an adapter in `root` would launch. */
function resolveCodexWrapper(root) {
  const requireFromRoot = createRequire(path.join(root, 'package.json'))
  const requireFromAdapter = createRequire(
    requireFromRoot.resolve('@agentclientprotocol/codex-acp/dist/index.js'),
  )
  return requireFromAdapter.resolve('@openai/codex/bin/codex.js')
}

module.exports = { applyPatches, resolveCodexWrapper }

if (require.main === module) {
  // Optional project root, so tests and packaging probes can patch a
  // standalone install; defaults to this repository.
  const root = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.join(__dirname, '..')
  const codexEntrypoint = resolveCodexWrapper(root)
  const source = fs.readFileSync(codexEntrypoint, 'utf8')
  const patched = applyPatches(source)
  if (patched !== source) {
    fs.writeFileSync(codexEntrypoint, patched)
  }
}
