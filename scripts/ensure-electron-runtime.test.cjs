// Copyright (C) 2026 SZTAKI, Department of Distributed Systems.
// SPDX-License-Identifier: Apache-2.0

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')

const scriptPath = path.join(__dirname, 'ensure-electron-runtime.js')
const source = fs.readFileSync(scriptPath, 'utf8')
const modulesRoot = path.resolve(__dirname, '..', 'node_modules')
const addons = [
  ['@theia/ffmpeg', 'ffmpeg.node', 'codecs'],
  ['native-keymap', 'keymapping.node', 'getKeyMap'],
  ['drivelist', 'drivelist.node', 'list', 8],
  ['keytar', 'keytar.node', 'getPassword', 3],
]

function runPreflight({ broken = [], status = 0, repair = true, spawnError, invalidExports = false, platform = 'darwin' } = {}) {
  const missing = new Set(broken)
  const rebuilds = []
  const errors = []
  const fileOperations = []
  let exitCode = 0
  const fakeRequire = (specifier) => {
    if (specifier === 'node:path') return path
    if (specifier === 'node:fs') return {
      readFileSync: file => path.basename(file) === 'version' ? '42.8.1'
        : platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron'
        : platform === 'win32' ? 'electron.exe' : 'electron',
      existsSync: () => true,
      statSync: () => ({ isFile: () => true, size: 100 }),
      mkdirSync: (directory, options) => fileOperations.push(['mkdir', directory, options]),
      copyFileSync: (from, to) => fileOperations.push(['copy', from, to]),
      chmodSync: (file, mode) => fileOperations.push(['chmod', file, mode]),
    }
    if (specifier === 'node:child_process') return {
      spawnSync: (executable, args, options) => {
        const name = path.relative(modulesRoot, options.cwd).split(path.sep).join('/')
        rebuilds.push({ name, executable, args })
        if (status === 0 && repair && !spawnError) missing.delete(name)
        return { status, error: spawnError }
      },
    }
    if (specifier === path.join(modulesRoot, 'electron', 'package.json')) return { version: '42.8.1' }
    for (const [name, binary, exportName] of addons) {
      if (specifier !== path.join(modulesRoot, name, 'build', 'Release', binary)) continue
      if (missing.has(name)) {
        if (invalidExports) return {}
        throw new Error('Native binary is missing or incompatible')
      }
      return { [exportName]: () => {} }
    }
    throw new Error(`Unexpected dependency: ${specifier}`)
  }
  fakeRequire.resolve = specifier => path.join(modulesRoot, specifier)
  vm.runInNewContext(source, {
    __dirname,
    require: fakeRequire,
    process: { env: {}, platform, arch: 'x64', execPath: process.execPath, exit: code => { exitCode = code } },
    console: { log() {}, error: message => errors.push(message) },
  }, { filename: scriptPath })
  return { rebuilds, errors, exitCode, fileOperations }
}

test('healthy native addons do not trigger rebuilds', () => {
  const { rebuilds, errors, exitCode } = runPreflight()
  assert.deepEqual({ rebuilds, errors, exitCode }, { rebuilds: [], errors: [], exitCode: 0 })
})

for (const platform of ['darwin', 'linux', 'win32']) {
  test(`stages the ripgrep executable while preserving native addon checks on ${platform}`, () => {
    const result = runPreflight({ platform, broken: ['drivelist'] })
    const executable = platform === 'win32' ? 'rg.exe' : 'rg'
    const target = path.resolve(__dirname, '..', 'electron-app', 'lib', 'backend', 'native', executable)
    assert.equal(result.exitCode, 0)
    assert.equal(result.rebuilds.length, 1)
    assert.equal(result.rebuilds[0].name, 'drivelist')
    assert.deepEqual(result.fileOperations[1], [
      'copy', path.join(modulesRoot, `@vscode/ripgrep-${platform}-x64`, 'bin', executable), target,
    ])
    const chmod = result.fileOperations.find(([operation]) => operation === 'chmod')
    if (platform === 'win32') assert.equal(chmod, undefined)
    else assert.deepEqual(chmod, ['chmod', target, 0o755])
  })
}

for (const [name, , , napiVersion] of addons) {
  test(`repairs a missing ${name} binary despite an existing rebuild cache`, () => {
    const result = runPreflight({ broken: [name] })
    assert.equal(result.exitCode, 0)
    assert.equal(result.rebuilds.length, 1)
    assert.equal(result.rebuilds[0].name, name)
    assert.equal(result.rebuilds[0].executable, process.execPath)
    assert.equal(result.rebuilds[0].args[1], 'rebuild')
    if (napiVersion) assert.ok(result.rebuilds[0].args.includes(`--napi_build_version=${napiVersion}`))
  })
}

test('repairs all missing addons in one preflight', () => {
  const result = runPreflight({ broken: addons.map(([name]) => name) })
  assert.equal(result.exitCode, 0)
  assert.equal(result.rebuilds.length, addons.length)
})

test('rebuilds binaries that load but lack their required exports', () => {
  const result = runPreflight({ broken: ['drivelist'], invalidExports: true })
  assert.equal(result.exitCode, 0)
  assert.equal(result.rebuilds.length, 1)
})

for (const options of [{ status: 1 }, { repair: false }, { spawnError: new Error('Compiler unavailable') }]) {
  test(`blocks startup if a native addon cannot be repaired: ${JSON.stringify(options)}`, () => {
    const result = runPreflight({ broken: ['drivelist'], ...options })
    assert.equal(result.exitCode, 1)
    assert.equal(result.rebuilds.length, 1)
    assert.match(result.errors[0], /drivelist/)
  })
}
