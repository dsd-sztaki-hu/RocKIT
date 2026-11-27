#!/usr/bin/env node

// The bundled Codex CLI starts codex.exe from a Node wrapper. On Windows,
// child_process.spawn creates a visible console unless windowsHide is set.
// Keep this narrow patch until @openai/codex applies the option upstream.
const fs = require('fs');
const { createRequire } = require('module');

const requireFromAdapter = createRequire(require.resolve('@agentclientprotocol/codex-acp/dist/index.js'));
const codexEntrypoint = requireFromAdapter.resolve('@openai/codex/bin/codex.js');
const source = fs.readFileSync(codexEntrypoint, 'utf8');
const original = 'const child = spawn(binaryPath, process.argv.slice(2), {\n  stdio: "inherit",\n  env,\n});';
const patched = 'const child = spawn(binaryPath, process.argv.slice(2), {\n  stdio: "inherit",\n  env,\n  windowsHide: true,\n});';

if (source.includes(patched)) {
  process.exit(0);
}
if (!source.includes(original)) {
  throw new Error('Codex CLI spawn code changed; review the Windows console patch.');
}
fs.writeFileSync(codexEntrypoint, source.replace(original, patched));
