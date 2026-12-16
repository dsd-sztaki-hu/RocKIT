const assert = require('node:assert/strict')
const fs = require('node:fs')
const test = require('node:test')
const {
  CODEX_PATCHES,
  CLAUDE_PATCHES,
  applyPatches,
  resolveAdapterEntry,
} = require('../../../scripts/hide-acp-console')

const repoRoot = require('node:path').join(__dirname, '..', '..', '..')

function pristineSource(filePath, patches) {
  let source = fs.readFileSync(filePath, 'utf8')
  for (const patch of patches) {
    source = source.replaceAll(patch.patched, patch.original)
  }
  return source
}

test('the ACP adapter patch adds windowsHide idempotently', () => {
  for (const [packageName, patches] of [
    ['@agentclientprotocol/codex-acp', CODEX_PATCHES],
    ['@agentclientprotocol/claude-agent-acp', CLAUDE_PATCHES],
  ]) {
    const filePath = resolveAdapterEntry(repoRoot, packageName)
    const pristine = pristineSource(filePath, patches)
    const once = applyPatches(pristine, patches, packageName)
    assert.notEqual(once, pristine)
    assert.match(once, /windowsHide: true/)
    assert.equal(applyPatches(once, patches, packageName), once, 'applying again is a no-op')
  }
})

test('the ACP adapter patch refuses drifted upstream code', () => {
  assert.throws(
    () => applyPatches('// unrelated source', CODEX_PATCHES, 'codex-acp'),
    /spawn code changed/,
  )
  assert.throws(
    () => applyPatches('// unrelated source', CLAUDE_PATCHES, 'claude-agent-acp'),
    /spawn code changed/,
  )
})
