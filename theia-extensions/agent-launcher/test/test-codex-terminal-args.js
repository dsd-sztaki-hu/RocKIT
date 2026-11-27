const assert = require('node:assert/strict')
const test = require('node:test')
const { ShellCommandBuilder } = require('@theia/process/lib/common/shell-command-builder')
const { buildCodexTerminalArgs } = require('../lib/electron-browser/codex-terminal-args')

test('Codex terminal instructions survive Theia cmd.exe command construction', () => {
  const args = buildCodexTerminalArgs('codex')
  assert.equal(args[0], 'codex')
  assert.equal(args[1], '-c')
  assert.match(args[2], /^developer_instructions='You are launched from inside RocKIT\./)
  assert.match(args[2], /launchContext set to inside_rockit and editorAlreadyOpen set to true/)
  assert.ok(!args[2].includes('"'))
  assert.ok(!args[2].includes('\n'))

  const command = new ShellCommandBuilder().buildCommand(
    { executable: 'C:\\Windows\\SYSTEM32\\cmd.exe' },
    { cwd: 'C:\\Users\\kados\\RO_Crate tests', args },
  )
  assert.match(command, /cmd \/C ""codex" "-c" "developer_instructions='/)
  assert.ok(!command.includes('\\"'), 'nested escaped quotes break cmd.exe parsing')
  assert.ok(!command.includes('^('), 'instructions must not become cmd.exe syntax')
})

test('Codex terminal command retains the selected Windows executable path', () => {
  const executable = 'C:\\Users\\kados\\AppData\\Roaming\\npm\\codex.cmd'
  const args = buildCodexTerminalArgs(executable)
  const command = new ShellCommandBuilder().buildCommand(
    { executable: 'C:\\Windows\\SYSTEM32\\cmd.exe' },
    { cwd: 'C:\\Users\\kados\\RO_Crate tests', args },
  )
  assert.ok(command.includes(`"${executable}"`))
  assert.ok(!command.includes('"codex"'))
})

