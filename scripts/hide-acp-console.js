#!/usr/bin/env node

// RocKIT bundles the ACP adapter JavaScript packages, but launches the
// user's own Codex and Claude CLIs. On Windows, child_process.spawn creates
// a visible console unless windowsHide is set. The adapters spawn their CLI
// without that option, so apply a narrow, idempotent patch to the two
// packaged adapter entry points during install/build/start.
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')

const CODEX_PATCHES = [
  {
    original:
      'codex = process.platform === "win32" ? (0, import_cross_spawn.default)(codexPath, appServerStartupArgs, { env: spawnEnv }) : spawn(codexPath, appServerStartupArgs, { env: spawnEnv });',
    patched:
      'codex = process.platform === "win32" ? (0, import_cross_spawn.default)(codexPath, appServerStartupArgs, { env: spawnEnv, windowsHide: true }) : spawn(codexPath, appServerStartupArgs, { env: spawnEnv, windowsHide: true });',
  },
  {
    original:
      'const options = {\n    env: process.env,\n    stdio: "inherit"\n  };',
    patched:
      'const options = {\n    env: process.env,\n    stdio: "inherit",\n    windowsHide: true\n  };',
  },
]

const CLAUDE_PATCHES = [
  {
    original:
      'const child = spawn(await claudeCliPath(), args, { stdio: "inherit" });',
    patched:
      'const child = spawn(await claudeCliPath(), args, { stdio: "inherit", windowsHide: true });',
  },
]

function applyPatches(source, patches, label) {
  let patched = source
  for (const patch of patches) {
    if (patched.includes(patch.patched)) {
      continue
    }
    if (!patched.includes(patch.original)) {
      throw new Error(
        `${label} spawn code changed; review the Windows console patch.`,
      )
    }
    patched = patched.replace(patch.original, patch.patched)
  }
  return patched
}

function patchFile(filePath, patches, label) {
  const source = fs.readFileSync(filePath, 'utf8')
  const patched = applyPatches(source, patches, label)
  if (patched !== source) {
    fs.writeFileSync(filePath, patched)
  }
  return patched !== source
}

function resolveAdapterEntry(root, packageName) {
  const requireFromRoot = createRequire(path.join(root, 'package.json'))
  return path.join(
    path.dirname(requireFromRoot.resolve(`${packageName}/package.json`)),
    'dist',
    'index.js',
  )
}

function patchAdapters(root) {
  const codex = resolveAdapterEntry(root, '@agentclientprotocol/codex-acp')
  const claude = resolveAdapterEntry(root, '@agentclientprotocol/claude-agent-acp')
  const changed = [
    patchFile(codex, CODEX_PATCHES, '@agentclientprotocol/codex-acp') && codex,
    patchFile(claude, CLAUDE_PATCHES, '@agentclientprotocol/claude-agent-acp') && claude,
  ].filter(Boolean)
  return changed
}

module.exports = {
  CODEX_PATCHES,
  CLAUDE_PATCHES,
  applyPatches,
  patchAdapters,
  resolveAdapterEntry,
}

if (require.main === module) {
  const root = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.join(__dirname, '..')
  try {
    patchAdapters(root)
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}
