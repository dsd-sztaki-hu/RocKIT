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

// Upgrade path: the previous version of this script (80606bd0^) inserted
// the same helper name above findCodexExecutable but with an older body,
// and placed its packaged call AFTER the alias lookup. Re-patching such a
// wrapper without reverting those insertions first would leave two
// top-level findPackagedCodexExecutable declarations — a SyntaxError in
// the wrapper's ES module — plus a duplicate const inside
// findCodexExecutable. Both legacy insertions are therefore stripped
// before the patches below run; each strip is an exact no-op on pristine
// and current-format sources, so clean installs and idempotency are
// unaffected. Kept verbatim from the old script so real-world installs
// patched by it are recognized byte-exactly.
const legacyPackagedLookupHelper = `// RocKIT packaging fallback: electron-builder re-homes the platform package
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

// The call block the previous version appended after the alias lookup.
const legacyLookupCall = `
  const packagedCodexExecutable = findPackagedCodexExecutable();
  if (packagedCodexExecutable) {
    return packagedCodexExecutable;
  }
`

/**
 * Applies both patches to the pinned Codex wrapper source. Pure string
 * transformation: returns the input unchanged when every patch is already
 * present, upgrades wrappers patched by the previous version of this
 * script by first reverting its legacy insertions, and throws when the
 * pinned upstream code drifted.
 */
function applyPatches(source) {
  let patched = source
  if (!patched.includes(patchedSpawn)) {
    if (!patched.includes(originalSpawn)) {
      throw new Error('Codex CLI spawn code changed; review the Windows console patch.')
    }
    patched = patched.replace(originalSpawn, patchedSpawn)
  }
  // Revert the previous version's insertions before patching, so its
  // legacy helper and call site cannot collide with the new ones.
  patched = patched
    .replace(`${legacyPackagedLookupHelper}\n\n${lookupAnchor}`, lookupAnchor)
    .replace(`${originalLookup}${legacyLookupCall}`, originalLookup)
  if (!patched.includes(patchedLookup)) {
    // A partially matching legacy patch must fail closed. Otherwise the new
    // helper or local const can collide with the leftover ESM declaration.
    if (
      /\bfunction\s+findPackagedCodexExecutable\s*\(/.test(patched) ||
      /\b(?:const|let|var)\s+packagedCodexExecutable\b/.test(patched)
    ) {
      throw new Error(
        'Codex CLI packaged lookup changed; review the prior patch before upgrading.',
      )
    }
    if (!patched.includes(originalLookup) || !patched.includes(lookupAnchor)) {
      throw new Error(
        'Codex CLI executable lookup changed; review the packaged binary patch.',
      )
    }
    patched = patched
      .replace(lookupAnchor, patchedLookup)
      .replace(lookupAnchor, `${packagedLookupHelper}\n\n${lookupAnchor}`)
  }
  // Refuse a malformed mixed-format wrapper even when the new call is
  // already present; duplicate top-level declarations are invalid ESM.
  const helperCount =
    patched.match(/\bfunction\s+findPackagedCodexExecutable\s*\(/g)?.length ?? 0
  const callCount =
    patched.match(/\b(?:const|let|var)\s+packagedCodexExecutable\b/g)?.length ?? 0
  if (helperCount !== 1 || callCount !== 1) {
    throw new Error(
      'Codex CLI packaged lookup changed; review the prior patch before upgrading.',
    )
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
