const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const {
  ACP_PROVIDER_DESCRIPTORS,
  CLAUDE_CODE_EXECUTABLE_ENV_VAR,
  CODEX_PATH_ENV_VAR,
  DEEPSEEK_CHECKOUT_ENV_VAR,
  PI_ADAPTER_ENV_VAR,
  detectAcpProviderLaunch,
  detectAcpProviderStatuses,
  liveDetectionContext,
  missingCompanionRuntimeDetail,
  parsePathEntries,
  resolveBundledClaudeAcpEntrypoint,
} = require('../lib/node/acp-provider-registry')
const {
  NATIVE_AGENT_PROVIDER_IDS,
} = require('../lib/common/native-agent-protocol')
const { resolveJsonRpcLaunch } = require('../lib/node/json-rpc-child-process')

function makeContext(overrides = {}) {
  return Object.assign(
    {
      platform: 'linux',
      env: { PATH: '/usr/bin:/bin' },
      homeDir: '/home/tester',
      exists: () => false,
    },
    overrides,
  )
}

test('the registry covers exactly the nine provider IDs', () => {
  assert.deepEqual(
    ACP_PROVIDER_DESCRIPTORS.map((descriptor) => descriptor.id),
    [...NATIVE_AGENT_PROVIDER_IDS],
  )
})

test('duplicate executable matches resolve deterministically to the first PATH hit', () => {
  const firstDir = '/opt/first/bin'
  const secondDir = '/opt/second/bin'
  const seen = []
  const context = makeContext({
    env: { PATH: `${firstDir}:${secondDir}` },
    exists: (candidate) => {
      seen.push(candidate)
      return (
        candidate === path.join(firstDir, 'opencode') ||
        candidate === path.join(secondDir, 'opencode')
      )
    },
  })
  const launch = detectAcpProviderLaunch('opencode', context)
  assert.equal(launch.command, path.join(firstDir, 'opencode'))
  assert.deepEqual(launch.args, ['acp'])
  assert.equal(launch.source, 'path')
  // The search stops at the first hit.
  assert.equal(seen.filter((candidate) => candidate.endsWith('opencode')).length, 1)
})

test('candidate order prefers the documented entry point name', () => {
  const dir = '/opt/tools'
  const context = makeContext({
    env: { PATH: dir },
    exists: (candidate) =>
      candidate === path.join(dir, 'qwen') || candidate === path.join(dir, 'qwen-code'),
  })
  const launch = detectAcpProviderLaunch('qwen', context)
  assert.equal(launch.command, path.join(dir, 'qwen'))
  assert.deepEqual(launch.args, ['--acp'])
})

test('Antigravity resolves its Windows CLI installation and ACP command', () => {
  const localAppData = 'C:\\Users\\Test User\\AppData\\Local'
  const agy = path.join(localAppData, 'agy', 'bin', 'agy.cmd')
  const context = makeContext({
    platform: 'win32',
    env: { PATH: 'C:\\Windows\\System32', LOCALAPPDATA: localAppData },
    exists: (candidate) => candidate === agy,
  })
  const launch = detectAcpProviderLaunch('antigravity', context)
  assert.equal(launch.command, agy)
  assert.deepEqual(launch.args, ['acp'])
  assert.deepEqual(launch.autoApprovingModeValues, ['accept-edits', 'auto'])
})

test('windows shims and spaced installation paths resolve and quote correctly', () => {
  const spacedDir = 'C:\\Program Files\\My Agents'
  const context = makeContext({
    platform: 'win32',
    env: { PATH: 'C:\\Windows\\System32', APPDATA: 'C:\\Users\\Test User\\AppData\\Roaming' },
    exists: (candidate) => candidate === path.join(spacedDir, 'opencode.cmd'),
  })
  // The shim lives in an OpenCode-specific directory, not on PATH.
  context.env.OPENCODE_INSTALL_DIR = spacedDir
  const launch = detectAcpProviderLaunch('opencode', context)
  assert.equal(launch.command, path.join(spacedDir, 'opencode.cmd'))
  assert.deepEqual(launch.args, ['acp'])
  // The transport routes the shim through cmd.exe with explicit quoting so
  // the spaced installation path survives.
  const spawnLine = resolveJsonRpcLaunch(launch.command, launch.args, 'win32')
  assert.equal(spawnLine.command, 'cmd.exe')
  assert.equal(spawnLine.args[3], `""${path.join(spacedDir, 'opencode.cmd')}" acp"`)
})

test('missing or uninstalled entry points are unavailable with an install hint', () => {
  const context = makeContext()
  for (const provider of ['codex', 'claude', 'opencode', 'gemini', 'antigravity', 'qwen', 'zcode', 'pi']) {
    const launch = detectAcpProviderLaunch(provider, context)
    assert.equal(launch, undefined, `${provider} without an installation is not detected`)
  }
  const statuses = detectAcpProviderStatuses(context)
  const claude = statuses.find((status) => status.provider === 'claude')
  assert.equal(claude.available, false)
  assert.match(claude.detail, /Claude Code|CLAUDE_CODE_EXECUTABLE/)
  const codex = statuses.find((status) => status.provider === 'codex')
  assert.equal(codex.available, false)
  assert.match(codex.detail, /Codex CLI|CODEX_PATH/)
})

test('bundled Claude ACP uses the user Claude CLI without a global adapter or system Node', () => {
  const entryPoint = '/app/app.asar.unpacked/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js'
  const claude = '/opt/agents/claude'
  const context = makeContext({
    env: { PATH: '/opt/agents' },
    bundledClaudeAcpEntrypoint: entryPoint,
    runtimeExecutable: '/app/rockit',
    electronRuntime: true,
    exists: (candidate) => candidate === entryPoint || candidate === claude,
  })
  const launch = detectAcpProviderLaunch('claude', context)
  assert.equal(launch.source, 'bundled')
  assert.equal(launch.command, '/app/rockit')
  assert.deepEqual(launch.args, [entryPoint])
  assert.equal(launch.env.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(launch.env[CLAUDE_CODE_EXECUTABLE_ENV_VAR], claude)
  const status = detectAcpProviderStatuses(context).find((item) => item.provider === 'claude')
  assert.equal(status.available, true)
  assert.match(status.detail, /bundled entry point/)
  assert.match(status.detail, /using \/opt\/agents\/claude/)

  // The adapter alone is not enough: without the user's Claude CLI the
  // provider stays unavailable and names the missing runtime.
  const missingCli = detectAcpProviderLaunch('claude', makeContext({
    env: { PATH: '/opt/agents' },
    bundledClaudeAcpEntrypoint: entryPoint,
    runtimeExecutable: '/app/rockit',
    electronRuntime: true,
    exists: (candidate) => candidate === entryPoint,
  }))
  assert.equal(missingCli, undefined)
  const missingStatus = detectAcpProviderStatuses(makeContext({
    env: { PATH: '/opt/agents' },
    bundledClaudeAcpEntrypoint: entryPoint,
    runtimeExecutable: '/app/rockit',
    electronRuntime: true,
    exists: (candidate) => candidate === entryPoint,
  })).find((item) => item.provider === 'claude')
  assert.equal(missingStatus.available, false)
  assert.match(missingStatus.detail, /runtime is missing/)
  assert.match(missingStatus.detail, /Claude Code/)
})

test('bundled Codex ACP uses the user Codex CLI and pins CODEX_PATH', () => {
  const entryPoint = '/app/app.asar.unpacked/node_modules/@agentclientprotocol/codex-acp/dist/index.js'
  const codex = '/opt/agents/codex'
  const context = makeContext({
    env: { PATH: '/opt/agents' },
    bundledCodexAcpEntrypoint: entryPoint,
    runtimeExecutable: '/app/rockit',
    electronRuntime: true,
    exists: (candidate) => candidate === entryPoint || candidate === codex,
  })
  const launch = detectAcpProviderLaunch('codex', context)
  assert.equal(launch.source, 'bundled')
  assert.equal(launch.command, '/app/rockit')
  assert.deepEqual(launch.args, [entryPoint])
  assert.equal(launch.env.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(launch.env[CODEX_PATH_ENV_VAR], codex)
  assert.equal(launch.env.INITIAL_AGENT_MODE, 'agent-full-access')
  assert.equal(launch.manualApprovalPolicy, 'best-effort')
  const status = detectAcpProviderStatuses(context).find((item) => item.provider === 'codex')
  assert.equal(status.available, true)
  assert.match(status.detail, /bundled entry point/)
  assert.match(status.detail, /using \/opt\/agents\/codex/)

  // Without the user's Codex CLI the adapter alone cannot run.
  const missingStatus = detectAcpProviderStatuses(makeContext({
    env: { PATH: '/opt/agents' },
    bundledCodexAcpEntrypoint: entryPoint,
    runtimeExecutable: '/app/rockit',
    electronRuntime: true,
    exists: (candidate) => candidate === entryPoint,
  })).find((item) => item.provider === 'codex')
  assert.equal(missingStatus.available, false)
  assert.match(missingStatus.detail, /runtime is missing/)
  assert.match(missingStatus.detail, /Codex CLI/)
})

test('explicit Claude and Codex CLI overrides are validated on every platform', () => {
  const claude = '/opt/claude/bin/claude'
  const codex = '/opt/codex/bin/codex'
  const base = {
    bundledClaudeAcpEntrypoint: '/app/claude-agent-acp/dist/index.js',
    bundledCodexAcpEntrypoint: '/app/codex-acp/dist/index.js',
    runtimeExecutable: '/app/rockit',
    electronRuntime: true,
  }
  const valid = makeContext({
    ...base,
    env: {
      PATH: '/usr/bin',
      [CLAUDE_CODE_EXECUTABLE_ENV_VAR]: claude,
      [CODEX_PATH_ENV_VAR]: codex,
    },
    exists: (candidate) =>
      candidate === claude || candidate === codex ||
      candidate === base.bundledClaudeAcpEntrypoint ||
      candidate === base.bundledCodexAcpEntrypoint,
  })
  assert.equal(
    detectAcpProviderLaunch('claude', valid).env[CLAUDE_CODE_EXECUTABLE_ENV_VAR],
    claude,
  )
  assert.equal(detectAcpProviderLaunch('codex', valid).env[CODEX_PATH_ENV_VAR], codex)

  // A set-but-broken override is reported as the misconfiguration instead
  // of silently falling back to PATH.
  const broken = makeContext({
    ...base,
    env: {
      PATH: '/opt/agents',
      [CLAUDE_CODE_EXECUTABLE_ENV_VAR]: 'relative/claude',
      [CODEX_PATH_ENV_VAR]: '/opt/missing/codex',
    },
    exists: (candidate) =>
      candidate === '/opt/agents/claude' || candidate === '/opt/agents/codex',
  })
  const claudeStatus = detectAcpProviderStatuses(broken).find((item) => item.provider === 'claude')
  assert.equal(claudeStatus.available, false)
  assert.match(claudeStatus.detail, /CLAUDE_CODE_EXECUTABLE is set but does not name an existing absolute file/)
  const codexStatus = detectAcpProviderStatuses(broken).find((item) => item.provider === 'codex')
  assert.equal(codexStatus.available, false)
  assert.match(codexStatus.detail, /CODEX_PATH is set but does not name an existing absolute file/)

  // Windows: Codex accepts npm .cmd shims through its cross-spawn launch;
  // Claude needs a native executable because its adapter spawns the CLI
  // directly.
  const windows = makeContext({
    platform: 'win32',
    env: { PATH: 'C:\\Tools' },
    bundledClaudeAcpEntrypoint: 'C:\\app\\claude-acp\\dist\\index.js',
    bundledCodexAcpEntrypoint: 'C:\\app\\codex-acp\\dist\\index.js',
    runtimeExecutable: 'C:\\app\\rockit.exe',
    exists: (candidate) =>
      candidate === path.join('C:\\Tools', 'claude.exe') ||
      candidate === path.join('C:\\Tools', 'claude.cmd') ||
      candidate === path.join('C:\\Tools', 'codex.cmd') ||
      candidate === 'C:\\app\\claude-acp\\dist\\index.js' ||
      candidate === 'C:\\app\\codex-acp\\dist\\index.js',
  })
  assert.equal(
    detectAcpProviderLaunch('codex', windows).env[CODEX_PATH_ENV_VAR],
    path.join('C:\\Tools', 'codex.cmd'),
  )
  assert.equal(
    detectAcpProviderLaunch('claude', windows).env[CLAUDE_CODE_EXECUTABLE_ENV_VAR],
    path.join('C:\\Tools', 'claude.exe'),
  )
  const shimOnly = makeContext({
    platform: 'win32',
    env: { PATH: 'C:\\Tools' },
    bundledClaudeAcpEntrypoint: 'C:\\app\\claude-acp\\dist\\index.js',
    runtimeExecutable: 'C:\\app\\rockit.exe',
    exists: (candidate) =>
      candidate === path.join('C:\\Tools', 'claude.cmd') ||
      candidate === 'C:\\app\\claude-acp\\dist\\index.js',
  })
  assert.equal(detectAcpProviderLaunch('claude', shimOnly), undefined)
  const shimStatus = detectAcpProviderStatuses(shimOnly).find((item) => item.provider === 'claude')
  assert.equal(shimStatus.available, false)
  assert.match(shimStatus.detail, /Claude Code|CLAUDE_CODE_EXECUTABLE/)

  const shimOverride = makeContext({
    platform: 'win32',
    env: {
      PATH: 'C:\\Tools',
      [CLAUDE_CODE_EXECUTABLE_ENV_VAR]: 'C:\\Tools\\claude.cmd',
    },
    bundledClaudeAcpEntrypoint: 'C:\\app\\claude-acp\\dist\\index.js',
    runtimeExecutable: 'C:\\app\\rockit.exe',
    exists: (candidate) =>
      candidate === 'C:\\Tools\\claude.cmd' ||
      candidate === 'C:\\app\\claude-acp\\dist\\index.js',
  })
  const shimOverrideStatus = detectAcpProviderStatuses(shimOverride).find(
    (item) => item.provider === 'claude',
  )
  assert.equal(shimOverrideStatus.available, false)
  assert.match(shimOverrideStatus.detail, /CLAUDE_CODE_EXECUTABLE is set to a Windows \.cmd\/\.bat shim/)
})

test('packaged Claude ACP launches from app.asar.unpacked', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-claude-asar-'))
  const relative = path.join('node_modules', '@agentclientprotocol', 'claude-agent-acp')
  const packagePath = path.join(root, 'app.asar', relative, 'package.json')
  const virtualEntry = path.join(root, 'app.asar', relative, 'dist', 'index.js')
  const physicalEntry = path.join(root, 'app.asar.unpacked', relative, 'dist', 'index.js')
  try {
    fs.mkdirSync(path.dirname(virtualEntry), { recursive: true })
    fs.mkdirSync(path.dirname(physicalEntry), { recursive: true })
    fs.writeFileSync(virtualEntry, '')
    fs.writeFileSync(physicalEntry, '')
    assert.equal(resolveBundledClaudeAcpEntrypoint(packagePath), physicalEntry)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('agent settings folders never make a provider available', () => {
  const home = '/home/tester'
  // Marker directories exist, but no ACP entry point executable does: the
  // detection must probe bin-directory candidates, not settings folders.
  const markers = new Set(
    ['.claude', '.codex', '.gemini', '.qwen', '.opencode', '.zcode'].map((marker) =>
      path.join(home, marker),
    ),
  )
  const context = makeContext({
    env: { PATH: '/usr/bin' },
    homeDir: home,
    exists: (candidate) => markers.has(candidate),
  })
  const statuses = detectAcpProviderStatuses(context)
  for (const status of statuses) {
    assert.equal(
      status.available,
      false,
      `${status.provider} must not be inferred from config folders`,
    )
  }
})

test('refresh picks up installations and removals', () => {
  const binDir = '/opt/agents'
  const env = { PATH: `/usr/bin:${binDir}` }
  const installed = new Set()
  const context = makeContext({
    env,
    exists: (candidate) => installed.has(candidate),
  })

  let statuses = detectAcpProviderStatuses(context)
  assert.equal(statuses.find((status) => status.provider === 'opencode').available, false)

  // Install: the same context shape with a new file flips availability.
  installed.add(path.join(binDir, 'opencode'))
  statuses = detectAcpProviderStatuses(context)
  assert.equal(statuses.find((status) => status.provider === 'opencode').available, true)
  assert.ok(
    statuses.find((status) => status.provider === 'opencode').detail
      .includes(path.join(binDir, 'opencode')),
  )

  // Remove.
  installed.delete(path.join(binDir, 'opencode'))
  statuses = detectAcpProviderStatuses(context)
  assert.equal(statuses.find((status) => status.provider === 'opencode').available, false)
})

test('DeepSeek Harness resolves a configured checkout or an installed dsh', () => {
  const checkout = '/home/tester/deepseek-harness'
  const pnpmDir = '/opt/pnpm'
  const env = { PATH: `/usr/bin:${pnpmDir}` }

  // Unconfigured and uninstalled: show both installation options.
  let statuses = detectAcpProviderStatuses(makeContext({ env }))
  let deepseek = statuses.find((status) => status.provider === 'deepseek')
  assert.equal(deepseek.available, false)
  assert.match(deepseek.detail, new RegExp(DEEPSEEK_CHECKOUT_ENV_VAR))
  assert.match(deepseek.detail, /npm install -g @deepseek-ai\/dsh/)

  // Configured but missing checkout: still unavailable.
  statuses = detectAcpProviderStatuses(
    makeContext({ env: { ...env, [DEEPSEEK_CHECKOUT_ENV_VAR]: checkout } }),
  )
  assert.equal(statuses.find((status) => status.provider === 'deepseek').available, false)

  // Configured with an existing checkout and pnpm: launch carries the
  // checkout as the process cwd, distinct from the session cwd.
  const launch = detectAcpProviderLaunch(
    'deepseek',
    makeContext({
      env: { ...env, [DEEPSEEK_CHECKOUT_ENV_VAR]: checkout },
      exists: (candidate) =>
        candidate === checkout || candidate === path.join(pnpmDir, 'pnpm'),
    }),
  )
  assert.equal(launch.command, path.join(pnpmDir, 'pnpm'))
  assert.deepEqual(launch.args, ['dsh', '--profile', 'acp'])
  assert.equal(launch.processCwd, checkout)
  assert.equal(launch.source, 'configured')
  assert.equal(detectAcpProviderStatuses(makeContext({
    env: { ...env, [DEEPSEEK_CHECKOUT_ENV_VAR]: checkout },
    exists: (candidate) =>
      candidate === checkout || candidate === path.join(pnpmDir, 'pnpm'),
  })).find((status) => status.provider === 'deepseek').available, true)

  // pnpm missing: unavailable.
  const noPnpm = detectAcpProviderLaunch(
    'deepseek',
    makeContext({
      env: { ...env, [DEEPSEEK_CHECKOUT_ENV_VAR]: checkout },
      exists: (candidate) => candidate === checkout,
    }),
  )
  assert.equal(noPnpm, undefined)

  // The published npm package exposes dsh directly; it needs no checkout
  // or pnpm and uses the crate as its process working directory.
  const installed = detectAcpProviderLaunch('deepseek', makeContext({
    env,
    exists: (candidate) => candidate === path.join(pnpmDir, 'dsh'),
  }))
  assert.equal(installed.command, path.join(pnpmDir, 'dsh'))
  assert.deepEqual(installed.args, ['--profile', 'acp'])
  assert.equal(installed.processCwd, undefined)
  assert.equal(installed.source, 'path')
  const installedStatus = detectAcpProviderStatuses(makeContext({
    env,
    exists: (candidate) => candidate === path.join(pnpmDir, 'dsh'),
  })).find((status) => status.provider === 'deepseek')
  assert.equal(installedStatus.available, true)
  assert.match(installedStatus.detail, /completed assistant messages/)

  const both = detectAcpProviderLaunch('deepseek', makeContext({
    env: { ...env, [DEEPSEEK_CHECKOUT_ENV_VAR]: checkout },
    exists: (candidate) =>
      candidate === checkout ||
      candidate === path.join(pnpmDir, 'pnpm') ||
      candidate === path.join(pnpmDir, 'dsh'),
  }))
  assert.equal(both.source, 'configured')
  assert.equal(both.processCwd, checkout)
})

test('DeepSeek desktop install resolves its bundled Windows CLI shim', () => {
  const localAppData = 'C:\\Users\\Test User\\AppData\\Local'
  const desktopShim = path.join(
    localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd',
  )
  const context = makeContext({
    platform: 'win32',
    env: { PATH: 'C:\\Windows\\System32', LOCALAPPDATA: localAppData },
    exists: (candidate) => candidate === desktopShim,
  })
  const launch = detectAcpProviderLaunch('deepseek', context)
  assert.equal(launch.command, desktopShim)
  assert.deepEqual(launch.args, ['--profile', 'acp'])
  assert.equal(launch.source, 'path')
  assert.equal(detectAcpProviderStatuses(context).find(
    (status) => status.provider === 'deepseek',
  ).available, true)
})

test('launch arguments stay separate from executable paths', () => {
  const dir = '/opt/gemini/bin'
  const launch = detectAcpProviderLaunch(
    'gemini',
    makeContext({
      env: { PATH: dir },
      exists: (candidate) => candidate === path.join(dir, 'gemini'),
    }),
  )
  assert.equal(launch.command, path.join(dir, 'gemini'))
  assert.deepEqual(launch.args, ['--acp'])
  assert.ok(!launch.command.includes('--acp'))
})

test('the Gemini launch leaves workspace trust to the user and their agent', () => {
  // Gemini CLI gates crate-local settings, commands, hooks, and the
  // ACP-passed stdio MCP servers behind its own folder trust. RocKIT must
  // not inject GEMINI_CLI_TRUST_WORKSPACE=true: that bypasses the user's
  // explicit trust decision and loads crate-local hooks, settings,
  // commands, and extra MCP servers before the user consented. The user's
  // own environment still flows through (inherited, explicitly supplied),
  // and the launch carries the actionable trust hint instead.
  const dir = '/opt/gemini/bin'
  const context = makeContext({
    env: { PATH: dir },
    exists: (candidate) => candidate === path.join(dir, 'gemini'),
  })
  const launch = detectAcpProviderLaunch('gemini', context)
  assert.equal(launch.env, undefined, 'no environment variable forces workspace trust')
  assert.match(launch.workspaceTrustHint ?? '', /Trust folder/)
  assert.match(launch.workspaceTrustHint ?? '', /GEMINI_CLI_TRUST_WORKSPACE/)
  const statuses = detectAcpProviderStatuses(context)
  const gemini = statuses.find((status) => status.provider === 'gemini')
  assert.equal(gemini.available, true)
  assert.match(gemini.detail, /Folder trust: .*Trust folder/)
})

test('providers without a trust mechanism carry no trust hint', () => {
  const dir = '/opt/agents'
  const context = makeContext({
    env: { PATH: dir },
    exists: (candidate) => candidate === path.join(dir, 'opencode'),
  })
  const launch = detectAcpProviderLaunch('opencode', context)
  assert.equal(launch.workspaceTrustHint, undefined)
  const statuses = detectAcpProviderStatuses(context)
  const opencode = statuses.find((status) => status.provider === 'opencode')
  assert.doesNotMatch(opencode.detail, /Folder trust/)
})

test('an installed but acceptance-blocked provider stays unavailable with its blocker', () => {
  const dir = '/opt/agents'
  const context = makeContext({
    env: { PATH: `/usr/bin:${dir}` },
    exists: (candidate) => candidate === path.join(dir, 'pi-acp') || candidate === path.join(dir, 'pi'),
  })
  const statuses = detectAcpProviderStatuses(context)

  // Pi keeps its MCP-wiring blocker (no configured opt-in here).
  const pi = statuses.find((status) => status.provider === 'pi')
  assert.equal(pi.available, false, 'Pi stays blocked until its MCP wiring passes acceptance')
  assert.match(pi.detail, /Entry point detected/)
  assert.match(pi.detail, /embedded chat is disabled: .*does not wire them to the Pi agent/)

  // DSH's committed-message output is disclosed, while its supported ACP
  // chat path is available.
  const deepseekContext = makeContext({
    env: {
      PATH: `/usr/bin:${dir}`,
      [DEEPSEEK_CHECKOUT_ENV_VAR]: '/home/tester/deepseek-harness',
    },
    exists: (candidate) =>
      candidate === '/home/tester/deepseek-harness' || candidate === path.join(dir, 'pnpm'),
  })
  const deepseek = detectAcpProviderStatuses(deepseekContext).find(
    (status) => status.provider === 'deepseek',
  )
  assert.equal(deepseek.available, true)
  assert.match(deepseek.detail, /completed assistant messages/)
})

test('ZCode needs the bridge and the headless CLI resolved together', () => {
  const dir = '/opt/agents'
  const cliBundle = '/opt/ZCode/resources/glm/zcode.cjs'
  const env = { PATH: `/usr/bin:${dir}` }
  const bridge = (candidate) => candidate === path.join(dir, 'zcode-acp-server')

  // Bridge alone: the headless CLI is named as the missing runtime, with
  // the desktop app bundle and ZCODE_BIN as the fixes.
  let statuses = detectAcpProviderStatuses(makeContext({ env, exists: bridge }))
  let zcode = statuses.find((status) => status.provider === 'zcode')
  assert.equal(zcode.available, false)
  assert.match(zcode.detail, /Entry point found, but its runtime is missing/)
  assert.match(zcode.detail, /install the ZCode desktop app/)
  assert.match(zcode.detail, /ZCODE_BIN/)

  // Bridge plus the official Linux bundle: available, and the launch pins
  // the exact CLI plus the low-privilege session-mode default.
  const installed = (candidate) => bridge(candidate) || candidate === cliBundle
  const launch = detectAcpProviderLaunch('zcode', makeContext({ env, exists: installed }))
  assert.equal(launch.source, 'path')
  assert.equal(launch.command, path.join(dir, 'zcode-acp-server'))
  assert.equal(launch.env.ZCODE_BIN, cliBundle, 'the exact resolved CLI is pinned')
  assert.equal(launch.env.ZCODE_ACP_MODE, 'build', 'the low-privilege mode is the default')
  statuses = detectAcpProviderStatuses(makeContext({ env, exists: installed }))
  zcode = statuses.find((status) => status.provider === 'zcode')
  assert.equal(zcode.available, true)
  assert.match(zcode.detail, /Detected entry point: .*zcode-acp-server/)
  assert.match(zcode.detail, /build mode/)
})

test('an explicit absolute ZCODE_BIN resolves the CLI and is pinned verbatim', () => {
  const dir = '/opt/agents'
  const cli = '/opt/zcode-clis/zcode.cjs'
  const cliBundle = '/opt/ZCode/resources/glm/zcode.cjs'
  const env = { PATH: `/usr/bin:${dir}`, ZCODE_BIN: cli }
  const exists = (candidate) =>
    candidate === path.join(dir, 'zcode-acp-server') ||
    candidate === cli ||
    candidate === cliBundle

  // The explicit value wins over the installed bundle (bridge precedence:
  // ZCODE_BIN is used verbatim) and is pinned as the launch target.
  const launch = detectAcpProviderLaunch('zcode', makeContext({ env, exists }))
  assert.equal(launch.env.ZCODE_BIN, cli)
  const statuses = detectAcpProviderStatuses(makeContext({ env, exists }))
  assert.equal(statuses.find((status) => status.provider === 'zcode').available, true)
})

test('a misconfigured ZCODE_BIN is reported as the missing runtime, not re-discovered', () => {
  const dir = '/opt/agents'
  const cliBundle = '/opt/ZCode/resources/glm/zcode.cjs'
  const exists = (candidate) =>
    candidate === path.join(dir, 'zcode-acp-server') || candidate === cliBundle

  // ZCODE_BIN points at a missing file while the bundle exists: the
  // explicit value wins and fails — detection never falls back onto the
  // bundle behind the user's configured value.
  const broken = makeContext({
    env: { PATH: `/usr/bin:${dir}`, ZCODE_BIN: '/opt/missing/zcode.cjs' },
    exists,
  })
  assert.equal(detectAcpProviderLaunch('zcode', broken), undefined)
  let zcode = detectAcpProviderStatuses(broken).find((status) => status.provider === 'zcode')
  assert.equal(zcode.available, false)
  assert.match(zcode.detail, /ZCODE_BIN is set but does not name an existing absolute file/)

  // A relative value is treated the same way: the launch must stay
  // deterministic, not depend on a working directory.
  const relative = makeContext({
    env: { PATH: `/usr/bin:${dir}`, ZCODE_BIN: 'zcode.cjs' },
    exists,
  })
  assert.equal(detectAcpProviderLaunch('zcode', relative), undefined)
  zcode = detectAcpProviderStatuses(relative).find((status) => status.provider === 'zcode')
  assert.equal(zcode.available, false)
  assert.match(zcode.detail, /ZCODE_BIN is set but does not name an existing absolute file/)
})

test('a Linux desktop launcher on PATH is not the headless CLI', () => {
  const dir = '/opt/agents'
  // The official Linux packages install the desktop launcher as `zcode` on
  // PATH — an extension-less native entry, not the CLI the bridge needs.
  const launcherOnPath = (candidate) =>
    candidate === path.join(dir, 'zcode-acp-server') || candidate === '/usr/bin/zcode'

  // Without a bundle the CLI is unresolved: the PATH entry is not accepted.
  const context = makeContext({
    env: { PATH: `/usr/bin:${dir}` },
    exists: launcherOnPath,
  })
  assert.equal(detectAcpProviderLaunch('zcode', context), undefined)
  let zcode = detectAcpProviderStatuses(context).find((status) => status.provider === 'zcode')
  assert.equal(zcode.available, false)
  assert.match(zcode.detail, /runtime is missing/)

  // With the bundle installed, the bundle — not the launcher — resolves.
  const withBundle = (candidate) => launcherOnPath(candidate) || candidate === '/opt/ZCode/resources/glm/zcode.cjs'
  const launch = detectAcpProviderLaunch(
    'zcode',
    makeContext({ env: { PATH: `/usr/bin:${dir}` }, exists: withBundle }),
  )
  assert.equal(launch.env.ZCODE_BIN, '/opt/ZCode/resources/glm/zcode.cjs')
  zcode = detectAcpProviderStatuses(
    makeContext({ env: { PATH: `/usr/bin:${dir}` }, exists: withBundle }),
  ).find((status) => status.provider === 'zcode')
  assert.equal(zcode.available, true)
})

test('PATH discovery of the ZCode CLI follows the platform rule', () => {
  // macOS: any `zcode` on PATH resolves, mirroring the bridge's PATH rule.
  const mac = detectAcpProviderLaunch(
    'zcode',
    makeContext({
      platform: 'darwin',
      env: { PATH: '/opt/tools:/usr/bin' },
      exists: (candidate) =>
        candidate === path.join('/opt/tools', 'zcode') ||
        candidate === path.join('/opt/tools', 'zcode-acp-server'),
    }),
  )
  assert.equal(mac.env.ZCODE_BIN, path.join('/opt/tools', 'zcode'))

  // Windows: only a directly spawnable executable resolves from PATH. The
  // published bridge launches the pinned non-JS ZCODE_BIN itself with no
  // shell (`[zcodeBin, app-server, --stdio]`, backend/resolve.js) and Node
  // refuses .cmd/.bat shims on a direct spawn, so an npm-style zcode.cmd
  // must not be pinned — with only the shim installed the launch stays
  // unresolved and names the missing runtime.
  const winShimOnly = detectAcpProviderLaunch(
    'zcode',
    makeContext({
      platform: 'win32',
      env: { PATH: 'C:\\npm;C:\\Tools' },
      exists: (candidate) =>
        candidate === path.join('C:\\npm', 'zcode-acp-server.cmd') ||
        candidate === path.join('C:\\Tools', 'zcode.cmd'),
    }),
  )
  assert.equal(winShimOnly, undefined, 'a .cmd shim is not a spawnable headless CLI')

  // A real zcode.exe on PATH resolves and is pinned.
  const winExe = detectAcpProviderLaunch(
    'zcode',
    makeContext({
      platform: 'win32',
      env: { PATH: 'C:\\npm;C:\\Tools' },
      exists: (candidate) =>
        candidate === path.join('C:\\npm', 'zcode-acp-server.cmd') ||
        candidate === path.join('C:\\Tools', 'zcode.exe'),
    }),
  )
  assert.equal(winExe.env.ZCODE_BIN, path.join('C:\\Tools', 'zcode.exe'))

  // With only the shim on PATH, resolution continues to the valid desktop
  // bundle, whose zcode.cjs the bridge runs through an explicit Node.
  const winBundle = path.join(
    '/home/tester',
    'AppData',
    'Local',
    'Programs',
    'ZCode',
    'resources',
    'glm',
    'zcode.cjs',
  )
  const winWithBundle = detectAcpProviderLaunch(
    'zcode',
    makeContext({
      platform: 'win32',
      env: { PATH: 'C:\\npm;C:\\Tools' },
      exists: (candidate) =>
        candidate === path.join('C:\\npm', 'zcode-acp-server.cmd') ||
        candidate === path.join('C:\\Tools', 'zcode.cmd') ||
        candidate === winBundle,
    }),
  )
  assert.equal(winWithBundle.env.ZCODE_BIN, winBundle, 'the desktop bundle carries the CLI')
})

test('the ZCode launch carries its verified permission-mode vocabulary', () => {
  const dir = '/opt/agents'
  const cliBundle = '/opt/ZCode/resources/glm/zcode.cjs'
  const exists = (candidate) =>
    candidate === path.join(dir, 'zcode-acp-server') || candidate === cliBundle
  const context = makeContext({ env: { PATH: `/usr/bin:${dir}` }, exists })

  // Guarded and edit auto-approve in the official CLI; build is the
  // verified manual mode the shared client switches such sessions to.
  const launch = detectAcpProviderLaunch('zcode', context)
  assert.deepEqual(launch.autoApprovingModeValues, ['guarded', 'edit'])
  assert.deepEqual(launch.manualModeValues, ['build'])

  // Providers without a verified vocabulary keep the generic detection:
  // nothing is copied into their launches.
  const claude = detectAcpProviderLaunch(
    'claude',
    makeContext({
      env: { PATH: `/usr/bin:${dir}` },
      exists: (candidate) =>
        candidate === path.join(dir, 'claude-agent-acp') ||
        candidate === path.join(dir, 'claude'),
    }),
  )
  assert.equal(claude.autoApprovingModeValues, undefined)
  assert.equal(claude.manualModeValues, undefined)
})

test('a resolver-only descriptor without companion names or hint reports a missing runtime instead of crashing', () => {
  // A descriptor whose runtime pieces resolve only through
  // `resolveCompanions` — no by-name companions, no custom hint — used to
  // crash the availability scan on `requiredCompanions!.join`. The detail
  // must be a sentence naming the install hint, never a throw.
  const descriptor = {
    id: 'zcode',
    label: 'ZCode',
    executables: ['zcode-acp-server'],
    args: [],
    resolveCompanions: () => undefined,
    loginInstructions: 'sign in',
    installHint: 'install the runtime piece',
  }
  const detail = missingCompanionRuntimeDetail(descriptor, makeContext({ env: {} }))
  assert.equal(typeof detail, 'string')
  assert.match(detail, /its required runtime piece did not resolve/)
  assert.match(detail, /install the runtime piece/)

  // The by-name fallback keeps its shape for descriptors that list names.
  const named = missingCompanionRuntimeDetail(
    {
      ...descriptor,
      resolveCompanions: undefined,
      requiredCompanions: ['pi'],
    },
    makeContext({ env: {} }),
  )
  assert.match(named, /^install pi \(install the runtime piece\)$/)
})

test("the user's own ZCODE_ACP_MODE choice is never overridden", () => {
  const dir = '/opt/agents'
  const cliBundle = '/opt/ZCode/resources/glm/zcode.cjs'
  const exists = (candidate) =>
    candidate === path.join(dir, 'zcode-acp-server') || candidate === cliBundle

  // Any explicit environment choice — including the unrestricted yolo —
  // flows through the inherited environment untouched: the launch adds no
  // ZCODE_ACP_MODE of its own, and the shared client's manual-approval
  // enforcement stays the guard for auto-approving sessions.
  for (const value of ['plan', 'build', 'edit', 'guarded', 'yolo']) {
    const launch = detectAcpProviderLaunch(
      'zcode',
      makeContext({
        env: { PATH: `/usr/bin:${dir}`, ZCODE_ACP_MODE: value },
        exists,
      }),
    )
    assert.equal(launch.env.ZCODE_ACP_MODE, undefined, `ZCODE_ACP_MODE=${value} is the user's`)
    assert.equal(launch.env.ZCODE_BIN, cliBundle)
  }

  // An empty value is no choice — the bridge reads it as unset and would
  // fall back to the unrestricted yolo default this replaces.
  const empty = detectAcpProviderLaunch(
    'zcode',
    makeContext({ env: { PATH: `/usr/bin:${dir}`, ZCODE_ACP_MODE: '' }, exists }),
  )
  assert.equal(empty.env.ZCODE_ACP_MODE, 'build')
})

test('the Pi adapter needs the Pi agent installed next to it', () => {
  const dir = '/opt/agents'
  const env = { PATH: `/usr/bin:${dir}` }
  const piInstalled = (candidate) => candidate === path.join(dir, 'pi-acp')

  // pi-acp without `pi`: the entry point exists but cannot run, so the
  // companion is named instead of the adapter the user did install.
  let statuses = detectAcpProviderStatuses(
    makeContext({ env, exists: piInstalled }),
  )
  let pi = statuses.find((status) => status.provider === 'pi')
  assert.equal(pi.available, false)
  assert.match(pi.detail, /runtime is missing: install pi/)

  // With both installed the launch resolves (still gated by acceptance).
  statuses = detectAcpProviderStatuses(
    makeContext({
      env,
      exists: (candidate) => piInstalled(candidate) || candidate === path.join(dir, 'pi'),
    }),
  )
  pi = statuses.find((status) => status.provider === 'pi')
  assert.equal(pi.available, false, 'Pi stays blocked until its MCP wiring passes acceptance')
  assert.match(pi.detail, /does not wire them to the Pi agent/)
  assert.match(pi.detail, /ROCKIT_ACP_PI_ADAPTER/, 'the blocker names the configured opt-in')
})

test('Pi resolves from the explicitly configured MCP-forwarding adapter', () => {
  const dir = '/opt/agents'
  const adapterPath = '/opt/builds/pi-acp/dist/index.js'
  const env = {
    PATH: `/usr/bin:${dir}`,
    [PI_ADAPTER_ENV_VAR]: adapterPath,
  }
  const everything = (candidate) =>
    candidate === adapterPath || candidate === path.join(dir, 'pi')

  // The configured launch resolves with the runtime capability requirement
  // armed, and the availability scan reports it as the enabled opt-in.
  const launch = detectAcpProviderLaunch('pi', makeContext({ env, exists: everything }))
  assert.equal(launch.command, adapterPath)
  assert.deepEqual(launch.args, [])
  assert.equal(launch.source, 'configured')
  assert.equal(launch.requireSessionMcpServers, true)

  const statuses = detectAcpProviderStatuses(makeContext({ env, exists: everything }))
  const pi = statuses.find((status) => status.provider === 'pi')
  assert.equal(pi.available, true, 'the explicitly configured adapter is the accepted opt-in')
  assert.match(pi.detail, /configured entry point/)
  // The scan's note names the real verification: the bounded initialize
  // probe the service layer runs during detection (and the launch-time
  // re-check), not a claim this pure scan itself made.
  assert.match(pi.detail, /availability is verified during detection/)

  // The configured adapter still needs the Pi runtime companion.
  const noPi = detectAcpProviderLaunch(
    'pi',
    makeContext({ env, exists: (candidate) => candidate === adapterPath }),
  )
  assert.equal(noPi, undefined)
  const blockedStatuses = detectAcpProviderStatuses(
    makeContext({ env, exists: (candidate) => candidate === adapterPath }),
  )
  const blocked = blockedStatuses.find((status) => status.provider === 'pi')
  assert.equal(blocked.available, false)
  assert.match(blocked.detail, /runtime is missing: install pi/)

  // A relative or missing configured path is ignored: no silent fallback
  // onto an arbitrary relative script, and no availability without the
  // exact installed entry point.
  assert.equal(
    detectAcpProviderLaunch(
      'pi',
      makeContext({ env: { ...env, [PI_ADAPTER_ENV_VAR]: 'pi-acp' }, exists: everything }),
    ),
    undefined,
  )
  assert.equal(
    detectAcpProviderLaunch(
      'pi',
      makeContext({
        env: { ...env, [PI_ADAPTER_ENV_VAR]: '/opt/builds/pi-acp/missing.js' },
        exists: everything,
      }),
    ),
    undefined,
  )
})

test('a PATH-detected Pi adapter stays blocked in the pure scan until its wire probe', () => {
  const dir = '/opt/agents'
  const context = makeContext({
    env: { PATH: `/usr/bin:${dir}` },
    exists: (candidate) =>
      candidate === path.join(dir, 'pi-acp') || candidate === path.join(dir, 'pi'),
  })
  // The pure scan cannot know if this build forwards MCP. The service probes
  // the resolved launch before making it available.
  const launch = detectAcpProviderLaunch('pi', context)
  assert.equal(launch.source, 'path')
  assert.equal(launch.requireSessionMcpServers, true)
  const statuses = detectAcpProviderStatuses(context)
  const pi = statuses.find((status) => status.provider === 'pi')
  assert.equal(pi.available, false)
  assert.match(pi.detail, /embedded chat is disabled/)
  assert.match(pi.detail, /does not wire them to the Pi agent/)
})

test('a resolved Pi launch points the adapter at the exact resolved pi companion', () => {
  const dir = '/opt/agents'
  const piBin = path.join(dir, 'pi')

  // PATH-detected launch (still acceptance-blocked, but the launch resolves
  // with the deterministic companion environment).
  const detected = detectAcpProviderLaunch(
    'pi',
    makeContext({
      env: { PATH: `/usr/bin:${dir}` },
      exists: (candidate) => candidate === path.join(dir, 'pi-acp') || candidate === piBin,
    }),
  )
  assert.equal(detected.source, 'path')
  assert.equal(detected.env.PI_ACP_PI_COMMAND, piBin, 'PI_ACP_PI_COMMAND names the resolved pi')
  assert.ok(detected.env.PATH.startsWith(`${path.dirname(piBin)}:`), 'exact dir prepended')

  // Configured launch: same deterministic companion environment.
  const adapterPath = '/opt/builds/pi-acp/dist/index.js'
  const configured = detectAcpProviderLaunch(
    'pi',
    makeContext({
      env: { PATH: `/usr/bin:${dir}`, [PI_ADAPTER_ENV_VAR]: adapterPath },
      exists: (candidate) => candidate === adapterPath || candidate === piBin,
    }),
  )
  assert.equal(configured.source, 'configured')
  assert.equal(configured.env.PI_ACP_PI_COMMAND, piBin)
  assert.ok(configured.env.PATH.startsWith(`${path.dirname(piBin)}:`))

  // Windows: the delimiter follows the platform, and the exact resolved
  // directory is still prepended (the companion sits in a common bin dir).
  // path.join keeps the registry's own join semantics on the test platform.
  const windowsDir = 'C:\\Program Files\\nodejs'
  const windowsBin = path.join(windowsDir, 'pi.exe')
  const windowsDetected = detectAcpProviderLaunch(
    'pi',
    makeContext({
      platform: 'win32',
      env: { PATH: 'C:\\Windows\\System32', [PI_ADAPTER_ENV_VAR]: 'C:\\Agents\\pi-acp.cmd' },
      exists: (candidate) => candidate === 'C:\\Agents\\pi-acp.cmd' || candidate === windowsBin,
    }),
  )
  assert.equal(windowsDetected.env.PI_ACP_PI_COMMAND, windowsBin)
  assert.equal(windowsDetected.env.PATH, `${windowsDir};C:\\Windows\\System32`)
})

test('quoted PATH entries are parsed, not treated as one literal entry', () => {
  const spacedDir = '/opt/my agents/bin'
  assert.deepEqual(parsePathEntries(`"${spacedDir}":/usr/bin`, 'linux'), [
    spacedDir,
    '/usr/bin',
  ])
  const context = makeContext({
    env: { PATH: `"${spacedDir}":/usr/bin` },
    exists: (candidate) => candidate === path.join(spacedDir, 'opencode'),
  })
  const launch = detectAcpProviderLaunch('opencode', context)
  assert.equal(launch.command, path.join(spacedDir, 'opencode'), 'the quoted entry resolved')

  // Single quotes and whitespace around entries are handled too.
  const singleQuoted = makeContext({
    env: { PATH: `  '${spacedDir}' : /usr/bin ` },
    exists: (candidate) => candidate === path.join(spacedDir, 'opencode'),
  })
  assert.equal(detectAcpProviderLaunch('opencode', singleQuoted).command, path.join(spacedDir, 'opencode'))

  // Windows: the semicolon delimiter with quoted entries.
  assert.deepEqual(
    parsePathEntries('"C:\\Program Files\\nodejs";C:\\bin', 'win32'),
    ['C:\\Program Files\\nodejs', 'C:\\bin'],
  )
})

test('the live existence check only accepts actual files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-detect-file-'))
  try {
    const name = process.platform === 'win32' ? 'opencode.cmd' : 'opencode'
    const executable = path.join(dir, name)
    fs.writeFileSync(executable, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    // A directory carrying the executable's name must not be chosen.
    const impostorDir = path.join(dir, 'bin')
    fs.mkdirSync(path.join(impostorDir, name), { recursive: true })

    const context = liveDetectionContext()
    assert.equal(context.exists(executable), true, 'a real executable file passes')
    assert.equal(context.exists(path.join(impostorDir, name)), false, 'a directory never passes')
    assert.equal(context.exists(path.join(dir, 'missing')), false, 'a missing path never passes')

    const launch = detectAcpProviderLaunch(
      'opencode',
      Object.assign(context, { env: { PATH: `${impostorDir}${path.delimiter}${dir}` } }),
    )
    assert.equal(launch.command, executable, 'the actual file wins over the same-named directory')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('acceptance-ready providers stay available when installed', () => {
  const dir = '/opt/agents'
  const context = makeContext({
    env: { PATH: `/usr/bin:${dir}` },
    exists: (candidate) =>
      candidate === path.join(dir, 'opencode') ||
      candidate === path.join(dir, 'qwen') ||
      candidate === path.join(dir, 'zcode-acp-server') ||
      candidate === '/opt/ZCode/resources/glm/zcode.cjs',
  })
  const statuses = detectAcpProviderStatuses(context)
  assert.equal(statuses.find((status) => status.provider === 'opencode').available, true)
  assert.equal(statuses.find((status) => status.provider === 'qwen').available, true)
  assert.equal(statuses.find((status) => status.provider === 'zcode').available, true)
})

test('an explicit Windows ZCODE_BIN shim is rejected like any misconfiguration', () => {
  const shim = path.join('C:\\npm', 'zcode.cmd')
  const bridge = path.join('C:\\npm', 'zcode-acp-server.cmd')
  const exists = (candidate) => candidate === bridge || candidate === shim
  const context = makeContext({
    platform: 'win32',
    env: { PATH: 'C:\\npm;C:\\Tools', ZCODE_BIN: shim },
    exists,
  })
  // The bridge spawns the pinned ZCODE_BIN itself with no shell and Node
  // refuses .cmd/.bat on a direct spawn, so the shim is a
  // misconfiguration reported as the missing runtime — never silently
  // re-discovered behind the configured value (no PATH or bundle search
  // may replace what the user pinned).
  assert.equal(detectAcpProviderLaunch('zcode', context), undefined)
  const zcode = detectAcpProviderStatuses(context).find(
    (status) => status.provider === 'zcode',
  )
  assert.equal(zcode.available, false)
  assert.match(zcode.detail, /ZCODE_BIN is set to a Windows \.cmd\/\.bat shim/)

  // A directly spawnable .exe and a JS .cjs entry still resolve verbatim.
  for (const value of [path.join('C:\\npm', 'zcode.exe'), 'C:\\tools\\zcode.cjs']) {
    const launch = detectAcpProviderLaunch(
      'zcode',
      makeContext({
        platform: 'win32',
        env: { PATH: 'C:\\npm;C:\\Tools', ZCODE_BIN: value },
        exists: (candidate) => candidate === bridge || candidate === value,
      }),
    )
    assert.equal(launch.env.ZCODE_BIN, value)
  }
})

test('a production-shaped DeepSeek checkout directory resolves as available', () => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-deepseek-checkout-'))
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-deepseek-bin-'))
  try {
    // A source checkout is a directory: the is-file `exists` predicate
    // rejects it by design, so the directory predicate decides. With the
    // checkout and pnpm in place the launch resolves and the availability
    // scan discloses the committed-message output behavior.
    fs.mkdirSync(path.join(checkout, 'src'), { recursive: true })
    fs.writeFileSync(path.join(checkout, 'package.json'), '{}\n')
    const pnpm = path.join(binDir, process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm')
    fs.writeFileSync(pnpm, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 })

    const context = liveDetectionContext()
    context.env = {
      PATH: binDir,
      LOCALAPPDATA: checkout,
      [DEEPSEEK_CHECKOUT_ENV_VAR]: checkout,
    }
    context.homeDir = path.join(checkout, 'home')
    const launch = detectAcpProviderLaunch('deepseek', context)
    assert.ok(launch, 'the checkout directory resolves the configured launch')
    assert.equal(launch.source, 'configured')
    assert.equal(launch.processCwd, checkout)
    assert.equal(launch.command, pnpm)

    const deepseek = detectAcpProviderStatuses(context).find(
      (status) => status.provider === 'deepseek',
    )
    assert.equal(deepseek.available, true)
    assert.match(deepseek.detail, /configured entry point/)
    assert.match(deepseek.detail, /completed assistant messages/)

    // A plain file at the checkout path is not a source checkout.
    const fileContext = liveDetectionContext()
    fileContext.env = {
      PATH: binDir,
      LOCALAPPDATA: checkout,
      [DEEPSEEK_CHECKOUT_ENV_VAR]: pnpm,
    }
    fileContext.homeDir = path.join(checkout, 'home')
    assert.equal(detectAcpProviderLaunch('deepseek', fileContext), undefined)
  } finally {
    fs.rmSync(checkout, { recursive: true, force: true })
    fs.rmSync(binDir, { recursive: true, force: true })
  }
})
