const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const {
  ACP_PROVIDER_DESCRIPTORS,
  DEEPSEEK_CHECKOUT_ENV_VAR,
  PI_ADAPTER_ENV_VAR,
  detectAcpProviderLaunch,
  detectAcpProviderStatuses,
  liveDetectionContext,
  parsePathEntries,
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

test('the registry covers exactly the eight provider IDs', () => {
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
  for (const provider of ['claude', 'opencode', 'gemini', 'qwen', 'zcode', 'pi']) {
    const launch = detectAcpProviderLaunch(provider, context)
    assert.equal(launch, undefined, `${provider} without an installation is not detected`)
  }
  const statuses = detectAcpProviderStatuses(context)
  const claude = statuses.find((status) => status.provider === 'claude')
  assert.equal(claude.available, false)
  assert.match(claude.detail, /claude-agent-acp/)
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
    if (status.provider === 'codex') {
      continue
    }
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
  assert.match(
    statuses.find((status) => status.provider === 'opencode').detail,
    new RegExp(path.join(binDir, 'opencode').replace(/\//g, '\\/')),
  )

  // Remove.
  installed.delete(path.join(binDir, 'opencode'))
  statuses = detectAcpProviderStatuses(context)
  assert.equal(statuses.find((status) => status.provider === 'opencode').available, false)
})

test('bundled Codex is always available', () => {
  const statuses = detectAcpProviderStatuses(makeContext())
  const codex = statuses.find((status) => status.provider === 'codex')
  assert.equal(codex.available, true)
  assert.equal(codex.detail, 'Bundled with RocKIT')
})

test('DeepSeek Harness resolves only from the configured checkout', () => {
  const checkout = '/home/tester/deepseek-harness'
  const pnpmDir = '/opt/pnpm'
  const env = { PATH: `/usr/bin:${pnpmDir}` }

  // Unconfigured: unavailable with the env var hint.
  let statuses = detectAcpProviderStatuses(makeContext({ env }))
  let deepseek = statuses.find((status) => status.provider === 'deepseek')
  assert.equal(deepseek.available, false)
  assert.match(deepseek.detail, new RegExp(DEEPSEEK_CHECKOUT_ENV_VAR))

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

  // pnpm missing: unavailable.
  const noPnpm = detectAcpProviderLaunch(
    'deepseek',
    makeContext({
      env: { ...env, [DEEPSEEK_CHECKOUT_ENV_VAR]: checkout },
      exists: (candidate) => candidate === checkout,
    }),
  )
  assert.equal(noPnpm, undefined)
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

  // A configured DeepSeek checkout is blocked the same way: the launch
  // resolves, but the streaming acceptance gap keeps it disabled.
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
  assert.equal(deepseek.available, false)
  assert.match(deepseek.detail, /incremental streaming/)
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
        candidate === '/opt/tools/zcode' || candidate === '/opt/tools/zcode-acp-server',
    }),
  )
  assert.equal(mac.env.ZCODE_BIN, '/opt/tools/zcode')

  // Windows: PATHEXT-style shims resolve the same way. path.join keeps
  // the registry's own join semantics on the test platform, like the
  // other Windows cases above.
  const win = detectAcpProviderLaunch(
    'zcode',
    makeContext({
      platform: 'win32',
      env: { PATH: 'C:\\npm;C:\\Tools' },
      exists: (candidate) =>
        candidate === path.join('C:\\npm', 'zcode-acp-server.cmd') ||
        candidate === path.join('C:\\Tools', 'zcode.cmd'),
    }),
  )
  assert.equal(win.command, path.join('C:\\npm', 'zcode-acp-server.cmd'))
  assert.equal(win.env.ZCODE_BIN, path.join('C:\\Tools', 'zcode.cmd'))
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

test('the stock PATH-detected Pi adapter stays blocked without the configured opt-in', () => {
  const dir = '/opt/agents'
  const context = makeContext({
    env: { PATH: `/usr/bin:${dir}` },
    exists: (candidate) =>
      candidate === path.join(dir, 'pi-acp') || candidate === path.join(dir, 'pi'),
  })
  // No ROCKIT_ACP_PI_ADAPTER: the PATH-detected stock adapter keeps its
  // blocker even though the launch itself resolves.
  const launch = detectAcpProviderLaunch('pi', context)
  assert.equal(launch.source, 'path')
  assert.equal(launch.requireSessionMcpServers, undefined)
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
  assert.match(detected.env.PATH, new RegExp(`^${dir.replace(/\//g, '\\/')}:`), 'exact dir prepended')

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
  assert.match(configured.env.PATH, new RegExp(`^${dir.replace(/\//g, '\\/')}:`))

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
    const executable = path.join(dir, 'opencode')
    fs.writeFileSync(executable, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    // A directory carrying the executable's name must not be chosen.
    const impostorDir = path.join(dir, 'bin')
    fs.mkdirSync(path.join(impostorDir, 'opencode'), { recursive: true })

    const context = liveDetectionContext()
    assert.equal(context.exists(executable), true, 'a real executable file passes')
    assert.equal(context.exists(path.join(impostorDir, 'opencode')), false, 'a directory never passes')
    assert.equal(context.exists(path.join(dir, 'missing')), false, 'a missing path never passes')

    const launch = detectAcpProviderLaunch(
      'opencode',
      Object.assign(context, { env: { PATH: `${impostorDir}:${dir}` } }),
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
