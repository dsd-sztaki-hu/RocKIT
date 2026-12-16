const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { NativeAgentServiceImpl } = require('../lib/node/native-agent-service-impl')
const { AcpAgentAdapter } = require('../lib/node/acp-agent-adapter')

const MOCK_AGENT = path.join(__dirname, 'fixtures', 'mock-acp-agent.js')

function fixtureExecutable(dir, name, mode, logPath) {
  const file = path.join(dir, process.platform === 'win32' ? `${name}.cmd` : name)
  const command = mode
    ? process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${MOCK_AGENT}" ${mode} "${logPath}"\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${MOCK_AGENT}" ${mode} "${logPath}"\n`
    : process.platform === 'win32' ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n'
  fs.writeFileSync(file, command, { mode: 0o755 })
  return file
}

function prependFixturePath(dir, previousPath) {
  return `${dir}${path.delimiter}${previousPath ?? ''}`
}

function mockLaunch(mode, logPath) {
  return {
    command: process.execPath,
    args: [MOCK_AGENT, mode, logPath],
    label: 'mock ACP agent',
  }
}

function readLog(logPath) {
  try {
    return fs
      .readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

function received(logPath, method) {
  return readLog(logPath)
    .map((entry) => entry.message)
    .filter((message) => message.method === method)
}

async function waitFor(predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) {
      return true
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(predicate(), `timed out waiting for ${label}`)
  return false
}

/**
 * Disposable history root so service tests never touch the real
 * `~/.rockit/native-chat-history`.
 */
async function withService(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-agent-service-test-'))
  const binDir = path.join(dir, 'bin')
  fs.mkdirSync(binDir, { recursive: true })
  fixtureExecutable(binDir, 'codex')
  if (process.platform === 'win32') {
    // Claude is spawned directly by its adapter/SDK; its Windows resolver
    // accepts native executables, not npm .cmd shims.
    fs.writeFileSync(path.join(binDir, 'claude.exe'), '')
  } else {
    fixtureExecutable(binDir, 'claude')
  }
  const previousPath = process.env.PATH
  process.env.PATH = prependFixturePath(binDir, previousPath)
  const service = new NativeAgentServiceImpl()
  // Service tests use synthetic provider installs; exercise Gemini's real
  // handshake probe separately instead of spawning the host's CLI on every scan.
  service.applyGeminiLaunchProbe = async (statuses) => statuses
  service.historyRoot = dir
  service.sessionsRoot = path.join(dir, 'sessions')
  service.promptHistoryPath = path.join(dir, 'prompt-history.json')
  try {
    return await run(service)
  } finally {
    process.env.PATH = previousPath
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}

function isolateFromHostZcodeBundle(service) {
  const detectionContext = service.detectionContext.bind(service)
  service.detectionContext = () => {
    const context = detectionContext()
    return {
      ...context,
      exists: (candidate) =>
        !candidate.startsWith('/Applications/ZCode.app/') && context.exists(candidate),
    }
  }
}

function fakeAdapter(behavior = {}) {
  return {
    sentTexts: [],
    dispatched: 0,
    disposed: false,
    shutdownDisposed: false,
    permissionAnswers: [],
    authenticated: 0,
    async send(text, onDispatched) {
      this.sentTexts.push(text)
      // Dispatch-time admission, like the real adapter: the prompt counts
      // as on the wire once this runs.
      this.dispatched += 1
      onDispatched?.()
    },
    async cancel() {
      return behavior.cancelResult !== undefined ? behavior.cancelResult : true
    },
    dispose() {
      this.disposed = true
    },
    disposeForShutdown() {
      this.shutdownDisposed = true
    },
    respondToPermission(requestId, optionId) {
      this.permissionAnswers.push({ requestId, optionId })
    },
    async authenticate() {
      this.authenticated += 1
    },
    isBusy() {
      return false
    },
  }
}

test('cancel keeps the session running when the peer is still working', async () => {
  await withService(async (service) => {
    const session = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    const adapter = fakeAdapter({ cancelResult: false })
    service.sessions.get(session.id).adapter = adapter
    session.status = 'running'

    const result = await service.cancel(session.id)

    assert.equal(result.status, 'running', 'a still-working peer keeps the running status')
    assert.equal(adapter.disposed, false)
  })
})

test('cancel marks the session ready when the turn ended', async () => {
  await withService(async (service) => {
    const session = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    const adapter = fakeAdapter({ cancelResult: true })
    service.sessions.get(session.id).adapter = adapter
    session.status = 'running'

    const result = await service.cancel(session.id)

    assert.equal(result.status, 'ready')
  })
})

test('sendMessage stores the visible user text and passes the formatted text on', async () => {
  await withService(async (service) => {
    const session = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    const adapter = fakeAdapter()
    service.sessions.get(session.id).adapter = adapter

    const result = await service.sendMessage({
      sessionId: session.id,
      text: 'fix the title',
      context: { selectedEntityId: './' },
    })

    assert.equal(result.messages[1].role, 'user')
    assert.equal(result.messages[1].text, 'fix the title', 'visible user text stays unchanged')
    assert.deepEqual(adapter.sentTexts, ['fix the title\n\nSelected RO-Crate entity: ./'])
  })
})

test('respondToPermission answers the adapter by request id and declines on omission', async () => {
  await withService(async (service) => {
    const session = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    const adapter = fakeAdapter()
    service.sessions.get(session.id).adapter = adapter

    const answered = await service.respondToPermission(session.id, 'perm-1', 'once')
    assert.equal(answered.id, session.id)
    const declined = await service.respondToPermission(session.id, 'perm-1')
    assert.equal(declined.id, session.id)
    const stale = await service.respondToPermission(session.id, 'perm-stale', 'once')
    assert.equal(stale.id, session.id)
    assert.deepEqual(
      adapter.permissionAnswers,
      [
        { requestId: 'perm-1', optionId: 'once' },
        { requestId: 'perm-1', optionId: undefined },
        { requestId: 'perm-stale', optionId: 'once' },
      ],
      'every click reaches the adapter; the adapter itself enforces id match',
    )

    await assert.rejects(
      service.respondToPermission('missing-session', 'perm-1', 'once'),
      /Unknown native agent session/,
    )
  })
})

test('a prompt stopped during startup is a system note, not an error, and stays retryable', async () => {
  await withService(async (service) => {
    const session = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    const stoppedError = new Error(
      'The prompt was not sent: the turn was stopped while the Codex ACP adapter was starting.',
    )
    stoppedError.userStopped = true
    const adapter = fakeAdapter()
    const record = service.sessions.get(session.id)
    let calls = 0
    adapter.send = async (text, onDispatched) => {
      calls += 1
      if (calls === 1) {
        throw stoppedError
      }
      adapter.sentTexts.push(text)
      onDispatched?.()
      // A real adapter completes the turn and publishes the ready status.
      record.session.status = 'ready'
    }
    service.sessions.get(session.id).adapter = adapter

    const result = await service.sendMessage({ sessionId: session.id, text: 'hello' })
    assert.equal(result.status, 'ready', 'the session stays ready for the retry')
    assert.equal(result.lastError, undefined, 'no error is recorded')
    assert.ok(
      result.messages.some(
        (message) => message.role === 'system' && /was not sent/.test(message.text),
      ),
      'the stop is visible as a system note',
    )
    assert.equal(
      result.messages.some((message) => message.role === 'error'),
      false,
    )

    // The retry goes through and works.
    const retry = await service.sendMessage({ sessionId: session.id, text: 'hello again' })
    assert.equal(retry.status, 'ready')
    assert.deepEqual(adapter.sentTexts, ['hello again'])
  })
})

test('authenticate runs the adapter sign-in and reports failures in the chat', async () => {
  await withService(async (service) => {
    const session = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    const adapter = fakeAdapter()
    service.sessions.get(session.id).adapter = adapter
    const result = await service.authenticate(session.id)
    assert.equal(adapter.authenticated, 1)
    assert.equal(result.id, session.id)
    assert.equal(result.status, 'ready', 'a successful sign-in leaves the session ready')

    const failing = fakeAdapter({
      // authenticate throws
    })
    failing.authenticate = async () => {
      throw new Error('Authentication required. Run `opencode auth login` first.')
    }
    service.sessions.get(session.id).adapter = failing
    const failed = await service.authenticate(session.id)
    assert.equal(failed.status, 'error')
    assert.match(failed.lastError, /Authentication required/)

    await assert.rejects(
      service.authenticate('missing-session'),
      /Unknown native agent session/,
    )
  })
})

test('model loading shows an authentication failure before a prompt and enables sign-in', async () => {
  await withService(async (service) => {
    const session = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    const adapter = fakeAdapter()
    adapter.loadModelOptions = async () => {
      throw new Error('Authentication required. Sign in to continue.')
    }
    service.sessions.get(session.id).adapter = adapter

    const failed = await service.loadModelOptions(session.id)
    assert.equal(failed.status, 'error')
    assert.match(failed.lastError, /Authentication required/)
    assert.equal(failed.messages.filter((message) => message.role === 'error').length, 1)

    const signedIn = await service.authenticate(session.id)
    assert.equal(adapter.authenticated, 1)
    assert.equal(signedIn.status, 'ready')
    assert.equal(signedIn.lastError, undefined)
  })
})

test('shutdown teardown prefers the synchronous hard kill', async () => {
  await withService(async (service) => {
    const session = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    const adapter = fakeAdapter()
    service.sessions.get(session.id).adapter = adapter

    service.onStop()

    assert.equal(adapter.shutdownDisposed, true, 'disposeForShutdown ran')
    assert.equal(adapter.disposed, false, 'the graceful dispose was skipped')
    assert.equal(service.sessions.size, 0)
  })
})

test('shutdown falls back to graceful dispose without the hard path', async () => {
  await withService(async (service) => {
    const session = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    const adapter = fakeAdapter()
    delete adapter.disposeForShutdown
    service.sessions.get(session.id).adapter = adapter

    service.onStop()

    assert.equal(adapter.disposed, true)
  })
})

test('provider statuses cover all nine IDs; missing CLIs stay unavailable', async () => {
  await withService(async (service) => {
    service.detectionContext = () => ({ platform: 'linux', env: { PATH: '/none' }, exists: () => false })
    const statuses = await service.listAcpProviders()
    assert.equal(statuses.length, 9)
    assert.deepEqual(
      statuses.map((status) => status.provider),
      ['codex', 'claude', 'opencode', 'gemini', 'antigravity', 'qwen', 'deepseek', 'zcode', 'pi'],
    )
    const codex = statuses.find((status) => status.provider === 'codex')
    assert.equal(codex.available, false)
    assert.match(codex.detail, /Codex CLI|CODEX_PATH|runtime is missing/)
    const refreshed = await service.refreshAcpProviders()
    assert.equal(refreshed.length, 9)
  })
})

test('reasoning level changes route to the live ACP adapter', async () => {
  await withService(async (service) => {
    const session = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    let selected
    service.sessions.get(session.id).adapter = {
      ...fakeAdapter(),
      async setEffort(value) { selected = value },
    }
    await service.setEffort(session.id, 'high')
    assert.equal(selected, 'high')
  })
})

test('starting a chat with an undetected provider fails with its install hint', async () => {
  await withService(async (service) => {
    isolateFromHostZcodeBundle(service)
    await assert.rejects(
      service.startSession({ provider: 'zcode', cwd: '/tmp/crate' }),
      /ZCode is not available for embedded chat\..*zcode-acp-server/,
    )
    // Claude embedded chat now requires the installed ACP adapter, not the
    // Claude CLI or a ~/.claude settings folder.
    service.detectProviderLaunch = () => undefined
    await assert.rejects(
      service.startSession({ provider: 'claude', cwd: '/tmp/crate' }),
      /Claude is not available for embedded chat\..*(Claude Code|CLAUDE_CODE_EXECUTABLE)/,
    )
  })
})

test('starting a chat with an installed but blocked provider fails with the blocker', async () => {
  // A PATH-detected stock pi-acp resolves its launch (the adapter and the
  // Pi agent are both installed), but the MCP-wiring acceptance gap keeps
  // it disabled: the same blocker the availability scan reports, enforced
  // by the launch path too.
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-pi-stock-'))
  for (const name of ['pi-acp', 'pi']) {
    fixtureExecutable(binDir, name)
  }
  const previousPath = process.env.PATH
  const previousAdapter = process.env.ROCKIT_ACP_PI_ADAPTER
  delete process.env.ROCKIT_ACP_PI_ADAPTER
  process.env.PATH = prependFixturePath(binDir, previousPath)
  try {
    await withService(async (service) => {
      await assert.rejects(
        service.startSession({ provider: 'pi', cwd: '/tmp/crate' }),
        /Pi Coding Agent is not enabled for embedded chat: .*did not verify as an MCP-forwarding build/,
      )
      const statuses = await service.listAcpProviders()
      const pi = statuses.find((status) => status.provider === 'pi')
      assert.equal(pi.available, false)
      assert.match(pi.detail, /embedded chat is disabled/)
    })
  } finally {
    process.env.PATH = previousPath
    if (previousAdapter === undefined) delete process.env.ROCKIT_ACP_PI_ADAPTER
    else process.env.ROCKIT_ACP_PI_ADAPTER = previousAdapter
    fs.rmSync(binDir, { recursive: true, force: true })
  }
})

test('a PATH-detected MCP-forwarding Pi adapter becomes available after a wire probe', async () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-pi-path-'))
  const logPath = path.join(binDir, 'acp.jsonl')
  fixtureExecutable(binDir, 'pi')
  const forwarding = fixtureExecutable(binDir, 'pi-acp', 'v1-mcp', logPath)
  const previousPath = process.env.PATH
  const previousAdapter = process.env.ROCKIT_ACP_PI_ADAPTER
  delete process.env.ROCKIT_ACP_PI_ADAPTER
  process.env.PATH = prependFixturePath(binDir, previousPath)
  try {
    await withService(async (service) => {
      const statuses = await service.refreshAcpProviders()
      const pi = statuses.find((status) => status.provider === 'pi')
      assert.equal(pi.available, true)
      assert.match(pi.detail, /Detected entry point/)
      assert.match(pi.detail, /negotiated ACP v1/)
      const session = await service.startSession({ provider: 'pi', cwd: process.cwd() })
      const adapter = service.sessions.get(session.id).adapter
      assert.equal(adapter.launchConfig.command, forwarding)
      assert.equal(adapter.launchConfig.requireSessionMcpServers, true)
      await service.closeSession(session.id)
    })
  } finally {
    process.env.PATH = previousPath
    if (previousAdapter === undefined) delete process.env.ROCKIT_ACP_PI_ADAPTER
    else process.env.ROCKIT_ACP_PI_ADAPTER = previousAdapter
    fs.rmSync(binDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('ZCode with only the bridge installed names the missing headless CLI', async () => {
  // The npm bridge is on PATH, but no headless ZCode CLI is resolved
  // anywhere (no ZCODE_BIN, no desktop app bundle): the chat refuses to
  // start and the availability scan names the missing runtime — the gate
  // that keeps a half-installed ZCode from failing at the first prompt.
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-zcode-acp-'))
  fixtureExecutable(binDir, 'zcode-acp-server')
  const previousPath = process.env.PATH
  const previousZcodeBin = process.env.ZCODE_BIN
  delete process.env.ZCODE_BIN
  process.env.PATH = prependFixturePath(binDir, previousPath)
  try {
    await withService(async (service) => {
      isolateFromHostZcodeBundle(service)
      await assert.rejects(
        service.startSession({ provider: 'zcode', cwd: '/tmp/crate' }),
        /ZCode is not available for embedded chat\./,
      )
      const statuses = await service.listAcpProviders()
      const zcode = statuses.find((status) => status.provider === 'zcode')
      assert.equal(zcode.available, false)
      assert.match(zcode.detail, /runtime is missing/)
      assert.match(zcode.detail, /install the ZCode desktop app/)
    })
  } finally {
    process.env.PATH = previousPath
    if (previousZcodeBin === undefined) {
      delete process.env.ZCODE_BIN
    } else {
      process.env.ZCODE_BIN = previousZcodeBin
    }
    fs.rmSync(binDir, { recursive: true, force: true })
  }
})

test('a configured Pi adapter is gated by the negotiated initialize probe, honestly', async () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-pi-acp-'))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-pi-acp-log-'))
  const logPath = path.join(dir, 'mock-agent-log.jsonl')
  fixtureExecutable(binDir, 'pi')
  // The configured adapter entry points are wrappers around the real mock
  // agent: one shaped like the stock pi-acp (accepts MCP servers but
  // advertises http:false — never wires them), one like the verified
  // MCP-forwarding build (http:true).
  const writeAdapterWrapper = (name, mode) => fixtureExecutable(binDir, name, mode, logPath)
  const stockLike = writeAdapterWrapper('pi-acp-stock-like', 'v1-no-mcp')
  const forwarding = writeAdapterWrapper('pi-acp-forwarding', 'v1-mcp')
  const previousPath = process.env.PATH
  const previousAdapter = process.env.ROCKIT_ACP_PI_ADAPTER
  delete process.env.ROCKIT_ACP_PI_ADAPTER
  process.env.PATH = prependFixturePath(binDir, previousPath)
  try {
    await withService(async (service) => {
      // Without the opt-in, a stock PATH-detected pi-acp stays blocked by
      // the same rule the availability scan reports.
      const stockAcp = fixtureExecutable(binDir, 'pi-acp')
      await assert.rejects(
        service.startSession({ provider: 'pi', cwd: '/tmp/crate' }),
        /Pi Coding Agent is not enabled for embedded chat: .*did not verify as an MCP-forwarding build/,
      )
      fs.rmSync(stockAcp)

      // A configured entry point shaped like the stock build is genuinely
      // gated during detection: the bounded initialize probe negotiates,
      // reads the wire advertisement, and reports the build unavailable —
      // it is never displayed as available to fail the first prompt later.
      process.env.ROCKIT_ACP_PI_ADAPTER = stockLike
      let statuses = await service.listAcpProviders()
      let pi = statuses.find((status) => status.provider === 'pi')
      assert.equal(pi.available, false, 'the stock-shaped configured build is unavailable')
      assert.match(pi.detail, /embedded chat is disabled/)
      assert.match(pi.detail, /does not advertise stdio MCP server support/)
      await assert.rejects(
        service.startSession({ provider: 'pi', cwd: '/tmp/crate' }),
        /Pi Coding Agent is not enabled for embedded chat: .*did not verify as an MCP-forwarding build/,
      )

      // The verified MCP-forwarding build shape passes the same probe and
      // launches through the shared client with the connect-time MCP
      // verification still armed as the in-session fallback diagnostic.
      process.env.ROCKIT_ACP_PI_ADAPTER = forwarding
      statuses = await service.refreshAcpProviders()
      pi = statuses.find((status) => status.provider === 'pi')
      assert.equal(pi.available, true, 'the forwarding configured build is available')
      assert.match(pi.detail, /configured entry point/)
      assert.match(pi.detail, /Verified during detection/)
      assert.match(pi.detail, /negotiated ACP v1/)
      const session = await service.startSession({ provider: 'pi', cwd: '/tmp/crate' })
      const adapter = service.sessions.get(session.id).adapter
      assert.equal(adapter.launchConfig.command, forwarding)
      assert.deepEqual(adapter.launchConfig.args, [])
      assert.equal(adapter.launchConfig.requireSessionMcpServers, true)
      await service.closeSession(session.id)
    })
  } finally {
    process.env.PATH = previousPath
    if (previousAdapter === undefined) {
      delete process.env.ROCKIT_ACP_PI_ADAPTER
    } else {
      process.env.ROCKIT_ACP_PI_ADAPTER = previousAdapter
    }
    fs.rmSync(binDir, { recursive: true, force: true })
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('an unavailable configured Pi probe makes the refresh path re-verify and the cache follow the exact command', async () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-pi-acp-cache-'))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-pi-acp-cache-log-'))
  const logPath = path.join(dir, 'mock-agent-log.jsonl')
  fixtureExecutable(binDir, 'pi')
  const wrapper = (name, mode) => fixtureExecutable(binDir, name, mode, logPath)
  const previousPath = process.env.PATH
  const previousAdapter = process.env.ROCKIT_ACP_PI_ADAPTER
  process.env.PATH = prependFixturePath(binDir, previousPath)
  try {
    await withService(async (service) => {
      process.env.ROCKIT_ACP_PI_ADAPTER = wrapper('pi-forwarding', 'v1-mcp')
      const first = await service.listAcpProviders()
      assert.equal(first.find((status) => status.provider === 'pi').available, true)

      // The same command is served from the probe cache without a fresh
      // spawn; a different exact command (a changed build) is re-probed.
      process.env.ROCKIT_ACP_PI_ADAPTER = wrapper('pi-stock', 'v1-no-mcp')
      const second = await service.listAcpProviders()
      assert.equal(
        second.find((status) => status.provider === 'pi').available,
        false,
        'a changed configured build is re-probed, not served from the cache',
      )
    })
  } finally {
    process.env.PATH = previousPath
    if (previousAdapter === undefined) {
      delete process.env.ROCKIT_ACP_PI_ADAPTER
    } else {
      process.env.ROCKIT_ACP_PI_ADAPTER = previousAdapter
    }
    fs.rmSync(binDir, { recursive: true, force: true })
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('claude launches its bundled adapter through the shared ACP client', async () => {
  await withService(async (service) => {
      const session = await service.startSession({ provider: 'claude', cwd: '/tmp/crate' })
      const adapter = service.sessions.get(session.id).adapter
      assert.equal(adapter.launchConfig.command, process.execPath)
      assert.match(adapter.launchConfig.args[0], /claude-agent-acp[\\/]dist[\\/]index\.js$/)
      assert.equal(adapter.launchConfig.source, 'bundled')
      assert.match(adapter.launchConfig.env.CLAUDE_CODE_EXECUTABLE, /claude(\.exe)?$/)
      assert.match(adapter.launchConfig.loginInstructions, /claude login/)

      // SDK-era history: readable transcripts, never a provider session id.
      const legacy = {
        id: 'session-claude-legacy',
        provider: 'claude',
        cwd: '/tmp/crate',
        title: 'Legacy Claude chat',
        preview: 'old answer',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:01.000Z',
        messageCount: 2,
        messages: [
          { id: 'm1', role: 'user', text: 'old question', createdAt: '2026-01-01T00:00:00.000Z' },
          { id: 'm2', role: 'assistant', text: 'old answer', createdAt: '2026-01-01T00:00:01.000Z' },
        ],
      }
      fs.mkdirSync(service.sessionsRoot, { recursive: true })
      fs.writeFileSync(
        path.join(service.sessionsRoot, `${legacy.id}.json`),
        JSON.stringify(legacy),
      )
      fs.writeFileSync(
        path.join(service.historyRoot, 'sessions-index.json'),
        JSON.stringify([
          {
            id: legacy.id,
            provider: legacy.provider,
            cwd: legacy.cwd,
            title: legacy.title,
            preview: legacy.preview,
            createdAt: legacy.createdAt,
            updatedAt: legacy.updatedAt,
            messageCount: legacy.messageCount,
          },
        ]),
      )

      const resumed = await service.startSession({
        provider: 'claude',
        cwd: '/tmp/crate',
        resumeSessionId: 'session-claude-legacy',
      })
      assert.equal(resumed.storedChatId, 'session-claude-legacy')
      assert.notEqual(resumed.id, 'session-claude-legacy', 'every open gets its own live identity')
      assert.equal(resumed.messages.length, 2, 'legacy Claude history stays readable')
      const resumedRecord = service.sessions.get(resumed.id)
      assert.equal(resumedRecord.providerSessionId, undefined)
      assert.equal(
        resumedRecord.adapter.restoredContextPending,
        true,
        'the transcript fallback is armed for the next prompt',
      )
  })
})

test('codex launches its bundled adapter with the user Codex CLI', async () => {
  await withService(async (service) => {
    const session = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    const adapter = service.sessions.get(session.id).adapter
    assert.equal(adapter.launchConfig.source, 'bundled')
    assert.match(adapter.launchConfig.args[0], /codex-acp[\\/]dist[\\/]index\.js$/)
    assert.match(adapter.launchConfig.env.CODEX_PATH, /codex(\.cmd)?$/)
    assert.equal(adapter.launchConfig.env.INITIAL_AGENT_MODE, 'agent-full-access')
    assert.equal(adapter.launchConfig.manualApprovalPolicy, 'best-effort')
  })
})

test('starting a chat with a locally detected provider uses the detected entry point', async () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-acp-detect-'))
  const opencode = fixtureExecutable(binDir, 'opencode')
  const previousPath = process.env.PATH
  process.env.PATH = prependFixturePath(binDir, previousPath)
  try {
    await withService(async (service) => {
      const session = await service.startSession({ provider: 'opencode', cwd: '/tmp/crate' })
      assert.equal(session.provider, 'opencode')
      assert.match(
        session.messages[0].text,
        /Native OpenCode chat started for \/tmp\/crate\./,
      )
      const adapter = service.sessions.get(session.id).adapter
      assert.equal(adapter.launchConfig.command, opencode)
      assert.deepEqual(adapter.launchConfig.args, ['acp'])
      // Externally detected providers keep the fail-closed default: an
      // auto-approving permission mode that cannot be switched to manual
      // fails the session instead of silently receiving prompts.
      assert.equal(
        adapter.launchConfig.manualApprovalPolicy,
        undefined,
        'external launches default to require-manual',
      )
      const statuses = await service.listAcpProviders()
      assert.equal(statuses.find((status) => status.provider === 'opencode').available, true)
    })
  } finally {
    process.env.PATH = previousPath
    fs.rmSync(binDir, { recursive: true, force: true })
  }
})

test('DeepSeek Harness starts and sends through the shared ACP client', async () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-dsh-acp-'))
  const logPath = path.join(binDir, 'acp.jsonl')
  const dsh = fixtureExecutable(binDir, 'dsh', 'v1', logPath)
  const previousPath = process.env.PATH
  process.env.PATH = prependFixturePath(binDir, previousPath)
  try {
    await withService(async (service) => {
      const crateCwd = process.cwd()
      const session = await service.startSession({ provider: 'deepseek', cwd: crateCwd })
      const adapter = service.sessions.get(session.id).adapter
      assert.equal(adapter.launchConfig.command, dsh)
      assert.deepEqual(adapter.launchConfig.args, ['--profile', 'acp'])
      assert.equal((await service.listAcpProviders()).find(
        (status) => status.provider === 'deepseek',
      ).available, true)
      await service.sendMessage({ sessionId: session.id, text: 'hello DSH' })
      assert.equal(received(logPath, 'session/prompt').length, 1)
      assert.equal(received(logPath, 'session/new')[0].params.cwd, crateCwd)
      await service.closeSession(session.id)
    })
  } finally {
    process.env.PATH = previousPath
    fs.rmSync(binDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('resuming stays scoped to the stored provider and crate', async () => {  await withService(async (service) => {
    const stored = {
      id: 'session-codex-legacy',
      provider: 'codex',
      cwd: '/tmp/crate',
      title: 'Legacy Codex chat',
      preview: 'old answer',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z',
      messageCount: 2,
      messages: [
        { id: 'm1', role: 'user', text: 'old question', createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 'm2', role: 'assistant', text: 'old answer', createdAt: '2026-01-01T00:00:01.000Z' },
      ],
    }
    fs.mkdirSync(service.sessionsRoot, { recursive: true })
    fs.writeFileSync(
      path.join(service.sessionsRoot, `${stored.id}.json`),
      JSON.stringify(stored),
    )
    fs.writeFileSync(
      path.join(service.historyRoot, 'sessions-index.json'),
      JSON.stringify([stored]),
    )

    // Matching provider and crate: the stored chat resumes through the
    // bundled Codex adapter.
    const resumed = await service.startSession({
      provider: 'codex',
      cwd: '/tmp/crate',
      resumeSessionId: 'session-codex-legacy',
    })
    assert.equal(resumed.storedChatId, 'session-codex-legacy')
    assert.equal(resumed.provider, 'codex')
    assert.equal(resumed.messages.length, 2, 'the stored transcript stays readable')

    // Another provider must not adopt the stored transcript: without the
    // scope check the service would load the Codex history but select the
    // Claude launch for it.
    await assert.rejects(
      service.startSession({
        provider: 'claude',
        cwd: '/tmp/crate',
        resumeSessionId: 'session-codex-legacy',
      }),
      /Codex chat for \/tmp\/crate and cannot be resumed as a Claude chat/,
    )
    // Another crate must not adopt it either.
    await assert.rejects(
      service.startSession({
        provider: 'codex',
        cwd: '/tmp/other-crate',
        resumeSessionId: 'session-codex-legacy',
      }),
      /cannot be resumed as a Codex chat for \/tmp\/other-crate/,
    )
    // The rejected starts left no live session behind.
    assert.equal(service.sessions.size, 1)
  })
})

test('stored chats keep working for new and legacy provider IDs', async () => {
  await withService(async (service) => {
    // This test covers stored-provider compatibility, not whether OpenCode is
    // installed on the developer's machine. Keep adapter discovery isolated so
    // a missing local executable does not turn the resumed chat read-only.
    service.createAdapter = async () => fakeAdapter()

    const legacyClaude = {
      id: 'session-claude-legacy',
      provider: 'claude',
      cwd: '/tmp/crate',
      title: 'Legacy Claude chat',
      preview: 'old answer',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z',
      messageCount: 2,
      messages: [
        { id: 'm1', role: 'user', text: 'old question', createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 'm2', role: 'assistant', text: 'old answer', createdAt: '2026-01-01T00:00:01.000Z' },
      ],
    }
    const modernOpenCode = {
      ...legacyClaude,
      id: 'session-opencode-new',
      provider: 'opencode',
      title: 'OpenCode chat',
      providerSessionId: 'ses_oc_1',
    }
    fs.mkdirSync(service.sessionsRoot, { recursive: true })
    for (const stored of [legacyClaude, modernOpenCode]) {
      fs.writeFileSync(
        path.join(service.sessionsRoot, `${stored.id}.json`),
        JSON.stringify(stored),
      )
    }
    fs.writeFileSync(
      path.join(service.historyRoot, 'sessions-index.json'),
      JSON.stringify([legacyClaude, modernOpenCode].map(({ messages, ...index }) => index)),
    )

    const all = await service.listChatSessions({ cwd: '/tmp/crate' })
    assert.equal(all.length, 2, 'both stored chats remain readable')

    const claudeSessions = await service.listChatSessions({ cwd: '/tmp/crate', provider: 'claude' })
    assert.deepEqual(claudeSessions.map((entry) => entry.id), ['session-claude-legacy'])

    const opencodeSessions = await service.listChatSessions({
      cwd: '/tmp/crate',
      provider: 'opencode',
    })
    assert.deepEqual(opencodeSessions.map((entry) => entry.id), ['session-opencode-new'])

    const resumed = await service.startSession({
      provider: 'opencode',
      cwd: '/tmp/crate',
      resumeSessionId: 'session-opencode-new',
    })
    assert.equal(resumed.storedChatId, 'session-opencode-new')
    assert.equal(
      resumed.messages.length,
      2,
      resumed.messages
        .slice(2)
        .map((message) => message.text)
        .join('\n'),
    )
    assert.equal(service.sessions.get(resumed.id).providerSessionId, 'ses_oc_1')

    // Prompt history accepts the new IDs too.
    service.recordPrompt('opencode', '/tmp/crate', 'new provider prompt')
    const history = await service.listPromptHistory({ cwd: '/tmp/crate', provider: 'opencode' })
    assert.deepEqual(history.map((entry) => entry.text), ['new provider prompt'])
  })
})

test('a stored chat stays readable when its provider entry point is gone', async () => {
  await withService(async (service) => {
    const stored = {
      id: 'session-claude-readonly',
      provider: 'claude',
      cwd: '/tmp/crate',
      title: 'Old Claude chat',
      preview: 'old answer',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z',
      messageCount: 2,
      messages: [
        { id: 'm1', role: 'user', text: 'old question', createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 'm2', role: 'assistant', text: 'old answer', createdAt: '2026-01-01T00:00:01.000Z' },
      ],
    }
    fs.mkdirSync(service.sessionsRoot, { recursive: true })
    fs.writeFileSync(
      path.join(service.sessionsRoot, `${stored.id}.json`),
      JSON.stringify(stored),
    )
    fs.writeFileSync(
      path.join(service.historyRoot, 'sessions-index.json'),
      JSON.stringify([stored]),
    )

    // Force a missing adapter even when the developer has installed Claude globally.
    service.detectProviderLaunch = () => undefined
    const previousPath = process.env.PATH
    process.env.PATH = '/usr/bin'
    let resumed
    try {
      resumed = await service.startSession({
        provider: 'claude',
        cwd: '/tmp/crate',
        resumeSessionId: stored.id,
      })
    } finally {
      process.env.PATH = previousPath
    }
    assert.equal(resumed.storedChatId, stored.id)
    assert.notEqual(resumed.id, stored.id, 'the reopen has its own live identity')
    assert.equal(resumed.messages.length, 3, 'transcript plus the read-only note')
    assert.ok(
      resumed.messages.some(
        (message) =>
          message.role === 'system' && /not available for embedded chat/.test(message.text),
      ),
      'the chat explains why it is read-only',
    )
    const record = service.sessions.get(resumed.id)
    assert.equal(record.adapter, undefined, 'no adapter is created for a read-only chat')

    // Sending explains what is missing instead of failing silently.
    const afterSend = await service.sendMessage({ sessionId: resumed.id, text: 'hello' })
    assert.equal(afterSend.status, 'error')
    assert.match(afterSend.lastError, /Claude is not available for embedded chat\..*(Claude Code|CLAUDE_CODE_EXECUTABLE)/)

    // New chats for the missing provider keep failing at the gate.
    await assert.rejects(
      service.startSession({ provider: 'claude', cwd: '/tmp/crate' }),
      /Claude is not available for embedded chat\./,
    )
  })
})

test('permission answers route by the card-owning session and its token', async () => {
  await withService(async (service) => {
    const first = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    const second = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    const firstAdapter = fakeAdapter()
    const secondAdapter = fakeAdapter()
    service.sessions.get(first.id).adapter = firstAdapter
    service.sessions.get(second.id).adapter = secondAdapter

    // The UI callback carries the id of the session that owns the clicked
    // card: the answer reaches exactly that session's adapter, never
    // whichever session happens to be currently open.
    const answered = await service.respondToPermission(first.id, 'perm-token-a', 'once')
    assert.equal(answered.id, first.id)
    assert.deepEqual(firstAdapter.permissionAnswers, [
      { requestId: 'perm-token-a', optionId: 'once' },
    ])
    assert.deepEqual(secondAdapter.permissionAnswers, [], 'another chat was never touched')

    // A card whose session was closed (a chat switch) is rejected outright
    // instead of answering some other session's pending request.
    await service.closeSession(second.id)
    await assert.rejects(
      service.respondToPermission(second.id, 'perm-token-b', 'once'),
      /Unknown native agent session/,
    )
  })
})

test('sendMessage is rejected while a sign-in is pending and works afterwards', async () => {
  await withService(async (service) => {
    const session = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    const adapter = fakeAdapter()
    let resolveAuth
    adapter.authenticate = () => new Promise((resolve) => { resolveAuth = resolve })
    service.sessions.get(session.id).adapter = adapter
    session.status = 'error'
    session.lastError = 'Authentication required. Run `opencode auth login` first.'
    const auth = service.authenticate(session.id)

    // No Send while the sign-in is pending.
    await assert.rejects(
      service.sendMessage({ sessionId: session.id, text: 'too early' }),
      /Sign-in is still in progress/,
    )
    assert.equal(
      session.messages.filter((message) => message.role === 'user').length,
      0,
      'the rejected send left no user message behind',
    )

    resolveAuth()
    const authed = await auth
    assert.equal(authed.status, 'ready', 'the sign-in resolved the credentials error')
    assert.equal(authed.lastError, undefined)

    // After the sign-in, the prompt goes through.
    const sent = await service.sendMessage({ sessionId: session.id, text: 'hello' })
    assert.deepEqual(adapter.sentTexts, ['hello'])
    assert.equal(
      sent.messages.some((message) => message.role === 'user' && message.text === 'hello'),
      true,
    )
  })
})

test('a sign-in completion never clobbers a newer failure or a busy session', async () => {
  await withService(async (service) => {
    const session = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    const adapter = fakeAdapter()
    let resolveAuth
    adapter.authenticate = () => new Promise((resolve) => { resolveAuth = resolve })
    service.sessions.get(session.id).adapter = adapter
    session.status = 'error'
    session.lastError = 'Authentication required.'
    const auth = service.authenticate(session.id)

    // A newer failure replaces the sign-in error while it is pending: the
    // stale completion must not resolve it.
    session.lastError = 'The agent exited unexpectedly.'
    resolveAuth()
    const result = await auth
    assert.equal(result.status, 'error', 'the newer failure is kept')
    assert.equal(result.lastError, 'The agent exited unexpectedly.')

    // A sign-in requested while a later send owns the session is refused
    // outright instead of racing it: the busy adapter never runs a second
    // authorization mid-turn.
    const busy = fakeAdapter()
    busy.isBusy = () => true
    service.sessions.get(session.id).adapter = busy
    session.status = 'error'
    session.lastError = 'Authentication required.'
    await assert.rejects(
      service.authenticate(session.id),
      /still working on the previous message/,
    )
    assert.equal(busy.authenticated, 0, 'the busy adapter never started a sign-in')
  })
})

test('a read-only chat keeps its stored history entry real across reopens and guarded sends', async () => {
  await withService(async (service) => {
    const stored = {
      id: 'session-claude-readonly-history',
      provider: 'claude',
      cwd: '/tmp/crate',
      title: 'Old Claude chat',
      preview: 'old answer',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z',
      messageCount: 2,
      messages: [
        { id: 'm1', role: 'user', text: 'old question', createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 'm2', role: 'assistant', text: 'old answer', createdAt: '2026-01-01T00:00:01.000Z' },
      ],
    }
    fs.mkdirSync(service.sessionsRoot, { recursive: true })
    fs.writeFileSync(
      path.join(service.sessionsRoot, `${stored.id}.json`),
      JSON.stringify(stored),
    )
    fs.writeFileSync(
      path.join(service.historyRoot, 'sessions-index.json'),
      JSON.stringify([stored]),
    )
    const readStored = () =>
      JSON.parse(fs.readFileSync(path.join(service.sessionsRoot, `${stored.id}.json`), 'utf8'))

    service.detectProviderLaunch = () => undefined
    const previousPath = process.env.PATH
    process.env.PATH = '/usr/bin'
    try {
      // Reopening twice supplies the real history each time: the read-only
      // note is live-only, so the stored transcript never accumulates notes
      // and the history entry keeps the real title, preview, and count.
      for (let reopen = 0; reopen < 2; reopen += 1) {
        const resumed = await service.startSession({
          provider: 'claude',
          cwd: '/tmp/crate',
          resumeSessionId: stored.id,
        })
        assert.equal(resumed.readOnly, true, 'the reopened chat is marked read-only')
        assert.equal(resumed.messages.length, 3, 'the real transcript plus one read-only note')
        const record = service.sessions.get(resumed.id)
        assert.equal(record.adapter, undefined, 'no adapter is started for a read-only chat')
        await service.closeSession(resumed.id)
      }
      const onDisk = readStored()
      assert.equal(onDisk.messages.length, 2, 'the stored transcript stays the real conversation')
      assert.equal(onDisk.title, 'Old Claude chat')
      assert.equal(onDisk.preview, 'old answer')
      assert.equal(onDisk.messageCount, 2)

      // The history listing still supplies the real entry, and it is not
      // presented as a send-capable chat (readOnly travels with the session).
      const listed = await service.listChatSessions({ cwd: '/tmp/crate', provider: 'claude' })
      assert.equal(listed.length, 1)
      assert.equal(listed[0].preview, 'old answer')
      assert.equal(listed[0].messageCount, 2)

      // A guarded send is visible in the live chat only: it is rejected
      // before persistence, so the stored transcript never records prompts
      // no agent ever saw.
      const resumed = await service.startSession({
        provider: 'claude',
        cwd: '/tmp/crate',
        resumeSessionId: stored.id,
      })
      const afterSend = await service.sendMessage({ sessionId: resumed.id, text: 'hello' })
      assert.equal(afterSend.status, 'error')
      assert.equal(afterSend.readOnly, true)
      assert.match(afterSend.lastError, /Claude is not available for embedded chat/)
      assert.equal(afterSend.messages.length, 5, 'the live transcript shows the attempt')
      assert.equal(readStored().messages.length, 2, 'the stored transcript never saw the send')

      // Renaming keeps working for a read-only chat without rewriting its
      // transcript from the live session.
      const renamed = await service.renameChatSession(resumed.id, 'Renamed Claude chat')
      assert.equal(renamed.title, 'Renamed Claude chat')
      assert.equal(readStored().title, 'Renamed Claude chat')
      assert.equal(readStored().messages.length, 2)

      // The initial entrypoint for NEW chats keeps the installed-only gate.
      await assert.rejects(
        service.startSession({ provider: 'claude', cwd: '/tmp/crate' }),
        /Claude is not available for embedded chat\./,
      )
    } finally {
      process.env.PATH = previousPath
    }
  })
})

test('a prompt stopped during setup is not persisted as sent nor replayed on the retry', async () => {
  await withService(async (service) => {
    const session = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    const stoppedError = new Error(
      'The prompt was not sent: the turn was stopped while the Codex ACP adapter was starting.',
    )
    stoppedError.userStopped = true
    const adapter = fakeAdapter()
    const record = service.sessions.get(session.id)
    let calls = 0
    adapter.send = async (text, onDispatched) => {
      calls += 1
      if (calls === 1) {
        throw stoppedError
      }
      adapter.sentTexts.push(text)
      onDispatched?.()
      // A real adapter completes the turn and publishes the ready status.
      record.session.status = 'ready'
    }
    service.sessions.get(session.id).adapter = adapter

    const stopped = await service.sendMessage({ sessionId: session.id, text: 'hello' })
    assert.equal(stopped.status, 'ready', 'the session stays ready for the retry')
    assert.equal(
      stopped.messages.some((message) => message.role === 'user' && message.text === 'hello'),
      false,
      'the never-dispatched prompt left no user message in the transcript',
    )
    const storedAfterStop = service.readStoredSession(session.id)
    assert.equal(
      storedAfterStop.messages.some((message) => message.role === 'user' && message.text === 'hello'),
      false,
      'the stored transcript never recorded the unsent prompt',
    )
    let promptHistory = await service.listPromptHistory({ cwd: '/tmp/crate', provider: 'codex' })
    assert.deepEqual(promptHistory, [], 'the never-dispatched prompt was not recorded as sent')

    // The retry goes through and stays a legitimately sent turn.
    const retry = await service.sendMessage({ sessionId: session.id, text: 'hello' })
    assert.equal(retry.status, 'ready')
    assert.deepEqual(adapter.sentTexts, ['hello'], 'the retry dispatches the prompt again')
    assert.equal(
      retry.messages.some((message) => message.role === 'user' && message.text === 'hello'),
      true,
      'the legitimately sent retry keeps its user message',
    )
    const storedAfterRetry = service.readStoredSession(session.id)
    assert.equal(
      storedAfterRetry.messages.filter(
        (message) => message.role === 'user' && message.text === 'hello',
      ).length,
      1,
      'exactly the sent turn is persisted',
    )
    promptHistory = await service.listPromptHistory({ cwd: '/tmp/crate', provider: 'codex' })
    assert.deepEqual(
      promptHistory.map((entry) => entry.text),
      ['hello'],
      'the sent retry is recorded as a sent prompt',
    )
  })
})

test('a prompt stopped during setup is not replayed as restored context on the retry (real adapter)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-agent-service-replay-'))
  const logPath = path.join(dir, 'mock-agent-log.jsonl')
  // The crate must exist: the adapter process runs with it as cwd.
  const crateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit acp fixture '))
  try {
    await withService(async (service) => {
      // An SDK-era saved chat: readable transcript, no provider session
      // id, so the transcript fallback is armed for the next prompt.
      const stored = {
        id: 'session-codex-replay',
        provider: 'codex',
        cwd: crateDir,
        title: 'Replay guard chat',
        preview: 'old answer',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:01.000Z',
        messageCount: 2,
        messages: [
          { id: 'm1', role: 'user', text: 'old question', createdAt: '2026-01-01T00:00:00.000Z' },
          { id: 'm2', role: 'assistant', text: 'old answer', createdAt: '2026-01-01T00:00:01.000Z' },
        ],
      }
      fs.mkdirSync(service.sessionsRoot, { recursive: true })
      fs.writeFileSync(
        path.join(service.sessionsRoot, `${stored.id}.json`),
        JSON.stringify(stored),
      )
      fs.writeFileSync(
        path.join(service.historyRoot, 'sessions-index.json'),
        JSON.stringify([stored]),
      )

      const resumed = await service.startSession({
        provider: 'codex',
        cwd: crateDir,
        resumeSessionId: stored.id,
      })
      const record = service.sessions.get(resumed.id)
      record.adapter = new AcpAgentAdapter(
        mockLaunch('slow-init', logPath),
        record,
        () => service.publish(record),
      )
      try {
        const first = service.sendMessage({ sessionId: resumed.id, text: 'try me' })
      await waitFor(() => received(logPath, 'initialize').length === 1, 'initialize sent')
      await service.cancel(resumed.id)
      const stopped = await first
      assert.equal(stopped.status, 'ready')
      assert.equal(
        stopped.messages.some((message) => message.role === 'user' && message.text === 'try me'),
        false,
        'the never-dispatched prompt is not kept as a sent turn',
      )

      await service.sendMessage({ sessionId: resumed.id, text: 'try me' })
      await waitFor(
        () => received(logPath, 'session/prompt').length === 1,
        'retry prompt dispatched',
      )

      const prompt = received(logPath, 'session/prompt')[0]
      const promptText = prompt.params.prompt.map((block) => block.text ?? '').join('')
      assert.match(promptText, /<restored_chat_transcript>/)
      assert.match(promptText, /old question/)
      assert.match(promptText, /old answer/)
      assert.equal(
        (promptText.match(/## user/g) || []).length,
        1,
        'the restored transcript contains exactly the stored user turn',
      )
      assert.equal(
        promptText.split('try me').length - 1,
        1,
        'the retried prompt appears exactly once (as the newest message, never as restored context)',
      )
      assert.equal(
        record.session.messages.filter(
          (message) => message.role === 'system' && /new agent session/.test(message.text),
        ).length,
        1,
        'the new-provider-session notice appears exactly once',
      )
      // The legitimately sent retry is kept as a sent turn.
      const storedAfterRetry = service.readStoredSession('session-codex-replay')
      assert.equal(
        storedAfterRetry.messages.filter(
          (message) => message.role === 'user' && message.text === 'try me',
        ).length,
        1,
        'exactly the sent retry is persisted',
      )
      } finally {
        // A failed assertion must not leak the mock agent process.
        record.adapter?.dispose?.()
      }
    })
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
    await fs.promises.rm(crateDir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

test('an immediate second send while the first is still settling persists and replays only the dispatched turn', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-agent-service-immediate-'))
  const logPath = path.join(dir, 'mock-agent-log.jsonl')
  const crateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit acp fixture '))
  try {
    await withService(async (service) => {
      const stored = {
        id: 'session-codex-immediate',
        provider: 'codex',
        cwd: crateDir,
        title: 'Immediate retry chat',
        preview: 'old answer',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:01.000Z',
        messageCount: 2,
        messages: [
          { id: 'm1', role: 'user', text: 'old question', createdAt: '2026-01-01T00:00:00.000Z' },
          { id: 'm2', role: 'assistant', text: 'old answer', createdAt: '2026-01-01T00:00:01.000Z' },
        ],
      }
      fs.mkdirSync(service.sessionsRoot, { recursive: true })
      fs.writeFileSync(
        path.join(service.sessionsRoot, `${stored.id}.json`),
        JSON.stringify(stored),
      )
      fs.writeFileSync(
        path.join(service.historyRoot, 'sessions-index.json'),
        JSON.stringify([stored]),
      )

      const resumed = await service.startSession({
        provider: 'codex',
        cwd: crateDir,
        resumeSessionId: stored.id,
      })
      const record = service.sessions.get(resumed.id)
      record.adapter = new AcpAgentAdapter(
        mockLaunch('slow-init', logPath),
        record,
        () => service.publish(record),
      )
      try {
        // The first send starts settling (slow initialize), the user stops
        // it, and a second send follows immediately — while the first is
        // still waiting for the same setup.
        const first = service.sendMessage({ sessionId: resumed.id, text: 'try me' })
        await waitFor(() => received(logPath, 'initialize').length === 1, 'initialize sent')
        await service.cancel(resumed.id)
        const second = service.sendMessage({ sessionId: resumed.id, text: 'try again' })
        const stopped = await first
        assert.notEqual(stopped.status, 'error', 'the stop is not a failure')
        assert.equal(
          stopped.status,
          'running',
          'the second send already owns the turn, so the stopped first send leaves it running',
        )
        assert.equal(
          stopped.messages.some((message) => message.role === 'user' && message.text === 'try me'),
          false,
          'the never-dispatched prompt is not kept as a sent turn',
        )
        await second

        // Exactly the second prompt reached the agent, and the restored
        // context is the stable stored transcript: the stopped prompt is
        // neither dispatched nor replayed.
        const prompts = received(logPath, 'session/prompt')
        assert.equal(prompts.length, 1, 'only the second prompt was dispatched')
        const promptText = prompts[0].params.prompt.map((block) => block.text ?? '').join('')
        assert.match(promptText, /old question/)
        assert.match(promptText, /old answer/)
        assert.equal(
          promptText.split('try me').length - 1,
          0,
          'the stopped first text never reached the agent in any form',
        )
        assert.equal(
          promptText.split('try again').length - 1,
          1,
          'the dispatched second text appears exactly once (as the newest message)',
        )

        // The persisted transcript and prompt history saw only the
        // dispatched turn.
        const storedAfter = service.readStoredSession(stored.id)
        assert.equal(
          storedAfter.messages.some((message) => message.role === 'user' && message.text === 'try me'),
          false,
          'the stopped prompt never persisted',
        )
        assert.equal(
          storedAfter.messages.filter(
            (message) => message.role === 'user' && message.text === 'try again',
          ).length,
          1,
          'exactly the dispatched retry persisted',
        )
        const promptHistory = await service.listPromptHistory({
          cwd: crateDir,
          provider: 'codex',
        })
        assert.deepEqual(
          promptHistory.map((entry) => entry.text),
          ['try again'],
          'only the dispatched prompt is recorded as sent',
        )
      } finally {
        record.adapter?.dispose?.()
      }
    })
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
    await fs.promises.rm(crateDir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

test('a prompt rejected by failed session setup is never persisted as a sent turn', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-agent-service-rejected-'))
  const logPath = path.join(dir, 'mock-agent-log.jsonl')
  const crateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit acp fixture '))
  try {
    await withService(async (service) => {
      const session = await service.startSession({ provider: 'codex', cwd: crateDir })
      const record = service.sessions.get(session.id)
      record.adapter = new AcpAgentAdapter(
        mockLaunch('fail-session-new', logPath),
        record,
        () => service.publish(record),
      )
      try {
        const failed = await service.sendMessage({ sessionId: session.id, text: 'hello' })
        assert.equal(failed.status, 'error', 'the setup failure is reported')
        assert.match(failed.lastError, /session setup failed/)
        assert.equal(
          failed.messages.some((message) => message.role === 'user' && message.text === 'hello'),
          false,
          'the never-dispatched prompt is not kept as a sent turn',
        )
        const storedAfterFailure = service.readStoredSession(session.id)
        assert.equal(
          storedAfterFailure.messages.some(
            (message) => message.role === 'user' && message.text === 'hello',
          ),
          false,
          'the stored transcript never recorded the unsent prompt',
        )
        let promptHistory = await service.listPromptHistory({ cwd: crateDir, provider: 'codex' })
        assert.deepEqual(promptHistory, [], 'no prompt history for a rejected startup')

        // The retry on a working launch persists its dispatched turn.
        record.adapter = new AcpAgentAdapter(
          mockLaunch('v2', logPath),
          record,
          () => service.publish(record),
        )
        const retried = await service.sendMessage({ sessionId: session.id, text: 'hello' })
        assert.equal(
          retried.messages.some((message) => message.role === 'user' && message.text === 'hello'),
          true,
          'the dispatched retry keeps its user message',
        )
        promptHistory = await service.listPromptHistory({ cwd: crateDir, provider: 'codex' })
        assert.deepEqual(
          promptHistory.map((entry) => entry.text),
          ['hello'],
        )
      } finally {
        record.adapter?.dispose?.()
      }
    })
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
    await fs.promises.rm(crateDir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

test('setup activity appended before dispatch never displaces the restored transcript snapshot', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-agent-service-activity-'))
  const logPath = path.join(dir, 'mock-agent-log.jsonl')
  const crateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit acp fixture '))
  try {
    await withService(async (service) => {
      // An SDK-era saved chat: the transcript fallback is armed for the
      // next prompt.
      const stored = {
        id: 'session-codex-activity',
        provider: 'codex',
        cwd: crateDir,
        title: 'Activity guard chat',
        preview: 'old answer',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:01.000Z',
        messageCount: 2,
        messages: [
          { id: 'm1', role: 'user', text: 'old question', createdAt: '2026-01-01T00:00:00.000Z' },
          { id: 'm2', role: 'assistant', text: 'old answer', createdAt: '2026-01-01T00:00:01.000Z' },
        ],
      }
      fs.mkdirSync(service.sessionsRoot, { recursive: true })
      fs.writeFileSync(
        path.join(service.sessionsRoot, `${stored.id}.json`),
        JSON.stringify(stored),
      )
      fs.writeFileSync(
        path.join(service.historyRoot, 'sessions-index.json'),
        JSON.stringify([stored]),
      )

      const resumed = await service.startSession({
        provider: 'codex',
        cwd: crateDir,
        resumeSessionId: stored.id,
      })
      const record = service.sessions.get(resumed.id)
      // trust-refused appends stderr activity during setup, before the
      // prompt is dispatched.
      record.adapter = new AcpAgentAdapter(
        mockLaunch('trust-refused', logPath),
        record,
        () => service.publish(record),
      )
      try {
        await service.sendMessage({ sessionId: resumed.id, text: 'try me' })

        const prompt = received(logPath, 'session/prompt')[0]
        const promptText = prompt.params.prompt.map((block) => block.text ?? '').join('')
        // The restored context is the stable snapshot: the stored
        // conversation, never the setup activity and never the prompt
        // itself as restored context.
        assert.match(promptText, /old question/)
        assert.match(promptText, /old answer/)
        assert.equal(
          promptText.split('try me').length - 1,
          1,
          'the prompt text appears exactly once (as the newest message)',
        )
        assert.doesNotMatch(promptText, /untrusted folder/)
        // The dispatch-time admission puts the user turn after the setup
        // activity in the live transcript, keeping real chronology.
        const activityIndex = resumed.messages.findIndex(
          (message) =>
            message.role === 'activity' &&
            (message.details ?? []).some((detail) => /untrusted folder/.test(detail.text)),
        )
        const userIndex = resumed.messages.findIndex(
          (message) => message.role === 'user' && message.text === 'try me',
        )
        assert.ok(activityIndex >= 0, 'the stderr activity landed in the transcript')
        assert.ok(userIndex > activityIndex, 'the user turn follows the setup activity')
      } finally {
        record.adapter?.dispose?.()
      }
    })
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
    await fs.promises.rm(crateDir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

test('authenticate is refused while a send is settling and while a cancellation is pending', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-agent-service-authrace-'))
  const logPath = path.join(dir, 'mock-agent-log.jsonl')
  const crateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit acp fixture '))
  try {
    await withService(async (service) => {
      const session = await service.startSession({ provider: 'codex', cwd: crateDir })
      const record = service.sessions.get(session.id)
      record.adapter = new AcpAgentAdapter(
        mockLaunch('slow-init', logPath),
        record,
        () => service.publish(record),
      )
      try {
        // A send is settling (slow initialize): the sign-in is refused
        // instead of racing the setup on the same connection.
        const first = service.sendMessage({ sessionId: session.id, text: 'try me' })
        await waitFor(() => received(logPath, 'initialize').length === 1, 'initialize sent')
        await assert.rejects(
          service.authenticate(session.id),
          /still working on the previous message/,
        )

        // While the cancellation is still pending, the sign-in is refused
        // too; once the turn has settled it runs (this mock advertises no
        // sign-in method, so it fails with that honest error).
        const canceling = service.cancel(session.id)
        await assert.rejects(
          service.authenticate(session.id),
          /still working on the previous message/,
        )
        await canceling
        await first
        const settled = await service.authenticate(session.id)
        assert.match(
          settled.lastError,
          /no in-chat sign-in method/,
          'once the turn settled, the sign-in itself runs (this mock advertises none)',
        )
      } finally {
        record.adapter?.dispose?.()
      }
    })
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
    await fs.promises.rm(crateDir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

test('two opens of the same stored chat split into one writer and one read-only follower', async () => {
  await withService(async (service) => {
    const stored = {
      id: 'session-codex-dual',
      provider: 'codex',
      cwd: '/tmp/crate',
      title: 'Dual open chat',
      preview: 'old answer',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z',
      messageCount: 2,
      messages: [
        { id: 'm1', role: 'user', text: 'old question', createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 'm2', role: 'assistant', text: 'old answer', createdAt: '2026-01-01T00:00:01.000Z' },
      ],
    }
    fs.mkdirSync(service.sessionsRoot, { recursive: true })
    fs.writeFileSync(
      path.join(service.sessionsRoot, `${stored.id}.json`),
      JSON.stringify(stored),
    )
    fs.writeFileSync(
      path.join(service.historyRoot, 'sessions-index.json'),
      JSON.stringify([stored]),
    )
    const mcpServer = {
      name: 'rocrate',
      command: '/mock/rocrate mcp server',
      args: ['--stdio'],
      env: { ROCKIT_MCP: '1' },
    }
    const readStored = () =>
      JSON.parse(fs.readFileSync(path.join(service.sessionsRoot, `${stored.id}.json`), 'utf8'))

    // Two opens of the same stored chat (two widgets or windows): each gets
    // its own live identity, but only the first is the writer — the second
    // is a clearly read-only follower, so the two opens can never persist
    // divergent snapshots over each other's updates (lost updates).
    const writer = await service.startSession({
      provider: 'codex',
      cwd: '/tmp/crate',
      resumeSessionId: stored.id,
      mcpServer,
    })
    const follower = await service.startSession({
      provider: 'codex',
      cwd: '/tmp/crate',
      resumeSessionId: stored.id,
      mcpServer,
    })
    assert.notEqual(writer.id, follower.id, 'each open has its own live identity')
    assert.equal(writer.storedChatId, stored.id)
    assert.equal(follower.storedChatId, stored.id)
    assert.equal(writer.readOnly, undefined, 'the first open is the writer')
    assert.equal(follower.readOnly, true, 'the second open is a read-only follower')
    assert.ok(
      follower.messages.some(
        (message) => message.role === 'system' && /already open in another RocKIT window/.test(message.text),
      ),
      'the follower open explains why it is read-only',
    )
    assert.equal(service.sessions.size, 2, 'no live record was replaced')
    assert.equal(service.sessions.get(writer.id).adapter !== undefined, true)
    assert.equal(service.sessions.get(follower.id).adapter, undefined, 'the follower starts no adapter')
    assert.deepEqual(service.sessions.get(writer.id).mcpServer, mcpServer)

    // The writer's dispatched turn persists; the follower cannot send at
    // all, so its (older) snapshot can never overwrite the writer's update.
    const writerAdapter = fakeAdapter()
    const writerRecord = service.sessions.get(writer.id)
    writerAdapter.send = async (text, onDispatched) => {
      writerAdapter.sentTexts.push(text)
      onDispatched?.()
      // A real adapter completes the turn and returns to ready.
      writerRecord.session.status = 'ready'
    }
    writerRecord.adapter = writerAdapter
    const sent = await service.sendMessage({ sessionId: writer.id, text: 'writer turn' })
    assert.equal(
      sent.messages.some((message) => message.role === 'user' && message.text === 'writer turn'),
      true,
    )
    const guarded = await service.sendMessage({ sessionId: follower.id, text: 'follower turn' })
    assert.equal(guarded.status, 'error')
    assert.match(guarded.lastError, /already open in another RocKIT window/)
    assert.equal(
      readStored().messages.some((message) => message.role === 'user' && message.text === 'follower turn'),
      false,
      'the follower send never touched the stored transcript',
    )
    assert.equal(
      readStored().messages.some((message) => message.role === 'user' && message.text === 'writer turn'),
      true,
      'the writer turn persisted',
    )

    // Closing either open never closes the other's live record: the writer
    // keeps sending on its own backend session after the follower closed.
    await service.closeSession(follower.id)
    assert.equal(service.sessions.has(follower.id), false)
    assert.equal(service.sessions.has(writer.id), true, 'the writer survived the follower close')
    const surviving = await service.sendMessage({ sessionId: writer.id, text: 'still here' })
    assert.deepEqual(writerAdapter.sentTexts, ['writer turn', 'still here'])
    assert.equal(
      surviving.messages.some((message) => message.role === 'user' && message.text === 'still here'),
      true,
    )
    await service.closeSession(writer.id)
    assert.equal(service.sessions.has(writer.id), false)

    // Reopen after the writer closed: the reservation was released, so the
    // new open becomes the writer and reads the recent full transcript
    // from disk — including the writer's dispatched turn.
    const reopened = await service.startSession({
      provider: 'codex',
      cwd: '/tmp/crate',
      resumeSessionId: stored.id,
      mcpServer,
    })
    assert.notEqual(reopened.id, writer.id)
    assert.equal(reopened.readOnly, undefined, 'the reopen after the writer close is the new writer')
    assert.equal(
      reopened.messages.some((message) => message.role === 'user' && message.text === 'writer turn'),
      true,
      'the reopen sees the recent full transcript',
    )

    // Deleting the stored chat disposes every live record persisting to
    // it, keyed by the stored identity.
    await service.deleteChatSession(stored.id)
    assert.equal(service.sessions.has(reopened.id), false, 'the surviving open was disposed')
    assert.equal((await service.listChatSessions({ cwd: '/tmp/crate' })).length, 0)
  })
})

test('concurrent starts of one stored chat reserve exactly one writer before the async launch', async () => {
  await withService(async (service) => {
    const stored = {
      id: 'session-codex-concurrent',
      provider: 'codex',
      cwd: '/tmp/crate',
      title: 'Concurrent open chat',
      preview: 'old answer',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z',
      messageCount: 2,
      messages: [
        { id: 'm1', role: 'user', text: 'old question', createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 'm2', role: 'assistant', text: 'old answer', createdAt: '2026-01-01T00:00:01.000Z' },
      ],
    }
    fs.mkdirSync(service.sessionsRoot, { recursive: true })
    fs.writeFileSync(
      path.join(service.sessionsRoot, `${stored.id}.json`),
      JSON.stringify(stored),
    )
    fs.writeFileSync(
      path.join(service.historyRoot, 'sessions-index.json'),
      JSON.stringify([stored]),
    )

    // Gate the async launch validation: the first start stays inside it
    // while the second start runs, proving the writer reservation happens
    // synchronously — before any await — so the concurrent start can
    // never also become a writer.
    const originalCreateAdapter = service.createAdapter.bind(service)
    let createCalls = 0
    let resumeCreate
    service.createAdapter = async (provider, record) => {
      createCalls += 1
      if (createCalls === 1) {
        await new Promise((resolve) => {
          resumeCreate = resolve
        })
      }
      return originalCreateAdapter(provider, record)
    }

    const firstStart = service.startSession({
      provider: 'codex',
      cwd: '/tmp/crate',
      resumeSessionId: stored.id,
    })
    const secondStart = service.startSession({
      provider: 'codex',
      cwd: '/tmp/crate',
      resumeSessionId: stored.id,
    })
    // The follower resolves without waiting for the gated launch.
    const follower = await secondStart
    assert.equal(follower.readOnly, true, 'the concurrent start is a read-only follower')
    assert.ok(/already open in another RocKIT window/.test(follower.messages.at(-1).text))
    resumeCreate()
    const writer = await firstStart
    assert.equal(writer.readOnly, undefined, 'the first start is the writer')
    assert.equal(createCalls, 1, 'only the writer resolved a launch')
    assert.equal(service.sessions.size, 2)
  })
})

test('a brand-new chat also reserves its stored id, so a later resume cannot double-write it', async () => {
  await withService(async (service) => {
    // A new chat persists under its own live id; that id must be reserved
    // too, or opening the saved chat from the history picker while the
    // original is still open would create a second writer over the same
    // stored file.
    const fresh = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    const adapter = fakeAdapter()
    const record = service.sessions.get(fresh.id)
    record.adapter = adapter
    record.session.status = 'ready'
    await service.sendMessage({ sessionId: fresh.id, text: 'first turn' })
    assert.equal(
      service.readStoredSession(fresh.id).messages.some(
        (message) => message.role === 'user' && message.text === 'first turn',
      ),
      true,
      'the new chat persisted under its own id',
    )

    const resumed = await service.startSession({
      provider: 'codex',
      cwd: '/tmp/crate',
      resumeSessionId: fresh.id,
    })
    assert.equal(resumed.storedChatId, fresh.id)
    assert.equal(resumed.readOnly, true, 'the resume while the original is open is read-only')
    const guarded = await service.sendMessage({ sessionId: resumed.id, text: 'second turn' })
    assert.match(guarded.lastError, /already open in another RocKIT window/)

    // After the original closes, the same resume becomes the writer and
    // sees the full transcript.
    await service.closeSession(fresh.id)
    const reopened = await service.startSession({
      provider: 'codex',
      cwd: '/tmp/crate',
      resumeSessionId: fresh.id,
    })
    assert.equal(reopened.readOnly, undefined)
    assert.equal(
      reopened.messages.some((message) => message.role === 'user' && message.text === 'first turn'),
      true,
    )
  })
})

test('an offline history widget reopen stays read-only even when the provider is installed', async () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-claude-installed-'))
  fixtureExecutable(binDir, 'claude-agent-acp')
  const previousPath = process.env.PATH
  process.env.PATH = prependFixturePath(binDir, previousPath)
  try {
    await withService(async (service) => {
      const stored = {
        id: 'session-claude-offline-history',
        provider: 'claude',
        cwd: '/tmp/crate',
        title: 'Offline history chat',
        preview: 'old answer',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:01.000Z',
        messageCount: 2,
        messages: [
          { id: 'm1', role: 'user', text: 'old question', createdAt: '2026-01-01T00:00:00.000Z' },
          { id: 'm2', role: 'assistant', text: 'old answer', createdAt: '2026-01-01T00:00:01.000Z' },
        ],
      }
      fs.mkdirSync(service.sessionsRoot, { recursive: true })
      fs.writeFileSync(
        path.join(service.sessionsRoot, `${stored.id}.json`),
        JSON.stringify(stored),
      )
      fs.writeFileSync(
        path.join(service.historyRoot, 'sessions-index.json'),
        JSON.stringify([stored]),
      )

      // The entry point IS installed, but the widget opens history-only
      // (its RO-Crate MCP connection was never prepared): no adapter may
      // start, so no send-capable session exists without the proxy.
      const session = await service.startSession({
        provider: 'claude',
        cwd: '/tmp/crate',
        resumeSessionId: stored.id,
        historyOnly: true,
      })
      assert.equal(session.readOnly, true, 'the history-only reopen is read-only')
      assert.equal(session.messages.length, 3, 'the stored transcript plus the read-only note')
      assert.ok(
        session.messages.some(
          (message) => message.role === 'system' && /RO-Crate MCP connection/.test(message.text),
        ),
        'the note explains how to get a send-capable chat',
      )
      const record = service.sessions.get(session.id)
      assert.equal(record.adapter, undefined, 'no adapter was created for a history-only open')
      assert.equal(
        service.storedChatWriters.has(stored.id),
        false,
        'a history-only open holds no writer slot',
      )

      // A guarded send explains itself with the history-only reason.
      const guarded = await service.sendMessage({ sessionId: session.id, text: 'hello' })
      assert.equal(guarded.status, 'error')
      assert.match(guarded.lastError, /RO-Crate MCP connection/)

      // Without the flag, the same installed provider resume stays the
      // normal send-capable writer path.
      const normal = await service.startSession({
        provider: 'claude',
        cwd: '/tmp/crate',
        resumeSessionId: stored.id,
      })
      assert.equal(normal.readOnly, undefined)
      assert.notEqual(service.sessions.get(normal.id).adapter, undefined)
    })
  } finally {
    process.env.PATH = previousPath
    fs.rmSync(binDir, { recursive: true, force: true })
  }
})

test('an explicit resume of a missing chat rejects instead of opening a blank chat', async () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-claude-installed-'))
  fixtureExecutable(binDir, 'claude-agent-acp')
  const previousPath = process.env.PATH
  process.env.PATH = prependFixturePath(binDir, previousPath)
  try {
    await withService(async (service) => {
      // The stored chat exists first, then is deleted: both shapes (an id
      // that never existed, and one whose chat was deleted meanwhile)
      // must reject — never silently open a new blank chat under the
      // resume request.
      const stored = {
        id: 'session-resume-deleted',
        provider: 'claude',
        cwd: '/tmp/crate',
        title: 'Deleted chat',
        preview: 'old answer',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:01.000Z',
        messageCount: 2,
        messages: [
          { id: 'm1', role: 'user', text: 'old question', createdAt: '2026-01-01T00:00:00.000Z' },
          { id: 'm2', role: 'assistant', text: 'old answer', createdAt: '2026-01-01T00:00:01.000Z' },
        ],
      }
      fs.mkdirSync(service.sessionsRoot, { recursive: true })
      fs.writeFileSync(
        path.join(service.sessionsRoot, `${stored.id}.json`),
        JSON.stringify(stored),
      )
      fs.writeFileSync(
        path.join(service.historyRoot, 'sessions-index.json'),
        JSON.stringify([stored]),
      )
      await service.deleteChatSession(stored.id)

      for (const input of [
        { resumeSessionId: 'never-existed-chat' },
        { resumeSessionId: stored.id },
        { resumeSessionId: 'never-existed-chat', historyOnly: true },
        { resumeSessionId: stored.id, historyOnly: true },
      ]) {
        await assert.rejects(
          service.startSession({ provider: 'claude', cwd: '/tmp/crate', ...input }),
          (error) => {
            assert.match(error.message, /no longer exists/)
            assert.match(error.message, new RegExp(input.resumeSessionId))
            return true
          },
        )
      }

      // No silent blank chat appeared, nothing is live, and no writer slot
      // was left behind by the rejected resumes.
      assert.equal(service.sessions.size, 0, 'no live session was created')
      assert.equal(service.storedChatWriters.size, 0, 'no writer slot was reserved')
      const listed = await service.listChatSessions()
      assert.equal(listed.length, 0, 'no blank chat was added to the history index')
    })
  } finally {
    process.env.PATH = previousPath
    fs.rmSync(binDir, { recursive: true, force: true })
  }
})

test('a stop followed by a late initialize rejection finishes intentionally stopped', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-agent-service-stopreject-'))
  const logPath = path.join(dir, 'mock-agent-log.jsonl')
  const crateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit acp fixture '))
  try {
    await withService(async (service) => {
      const session = await service.startSession({ provider: 'codex', cwd: crateDir })
      const record = service.sessions.get(session.id)
      record.adapter = new AcpAgentAdapter(
        mockLaunch('slow-init-reject', logPath),
        record,
        () => service.publish(record),
      )
      try {
        // The send is settling inside the slow initialize; the user stops.
        const first = service.sendMessage({ sessionId: session.id, text: 'hello' })
        await waitFor(() => received(logPath, 'initialize').length === 1, 'initialize sent')
        await service.cancel(session.id)
        const stopped = await first
        // The initialize rejection lands AFTER the stop: the stop owns the
        // outcome — no error status, no error message, a system note.
        assert.equal(stopped.status, 'ready', 'the intentionally stopped chat stays ready')
        assert.equal(stopped.lastError, undefined)
        assert.ok(
          stopped.messages.some(
            (message) => message.role === 'system' && /was not sent/.test(message.text),
          ),
          'the stop is visible as a system note',
        )
        assert.equal(
          stopped.messages.some((message) => message.role === 'error'),
          false,
          'the late rejection never overwrote the stopped state',
        )
        assert.equal(
          stopped.messages.some((message) => message.role === 'user' && message.text === 'hello'),
          false,
          'the never-dispatched prompt left no user message',
        )

        // The fast retry reports the real handshake failure itself: the
        // chat ends in error with exactly one error message — the retry's
        // own, never a duplicate of the stopped send's outcome.
        const retried = await service.sendMessage({ sessionId: session.id, text: 'hello again' })
        assert.equal(retried.status, 'error')
        assert.match(retried.lastError, /rejected the ACP v2 handshake: internal error/)
        assert.equal(
          retried.messages.filter((message) => message.role === 'error').length,
          1,
          'exactly the retry error, no duplicate from the stopped send',
        )
        assert.equal(received(logPath, 'session/prompt').length, 0, 'no prompt was ever dispatched')
      } finally {
        record.adapter?.dispose?.()
      }
    })
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
    await fs.promises.rm(crateDir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

test('a stop-then-retry interleaving never lets the stale stopped send clobber the retry', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-agent-service-stoprace-'))
  const logPath = path.join(dir, 'mock-agent-log.jsonl')
  const crateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit acp fixture '))
  try {
    await withService(async (service) => {
      const session = await service.startSession({ provider: 'codex', cwd: crateDir })
      const record = service.sessions.get(session.id)
      record.adapter = new AcpAgentAdapter(
        mockLaunch('slow-init-reject', logPath),
        record,
        () => service.publish(record),
      )
      try {
        // Send, stop, and immediately retry — the first send is still
        // settling inside the same slow initialize when the retry starts.
        const first = service.sendMessage({ sessionId: session.id, text: 'hello' })
        await waitFor(() => received(logPath, 'initialize').length === 1, 'initialize sent')
        await service.cancel(session.id)
        const second = service.sendMessage({ sessionId: session.id, text: 'hello again' })
        const stopped = await first
        assert.ok(
          stopped.messages.some(
            (message) => message.role === 'system' && /was not sent/.test(message.text),
          ),
          'the stopped send reports its stop as a system note',
        )
        assert.equal(
          stopped.messages.some((message) => message.role === 'error'),
          false,
          'the stopped send contributed no error',
        )
        // The retry owns the outcome: the shared startup failed for real,
        // and only the retry's error is recorded.
        const retried = await second
        assert.equal(retried.status, 'error')
        assert.equal(
          retried.messages.filter((message) => message.role === 'error').length,
          1,
          'exactly the retry error',
        )
        assert.match(retried.lastError, /rejected the ACP v2 handshake: internal error/)
        assert.equal(received(logPath, 'session/prompt').length, 0, 'no prompt was dispatched')
      } finally {
        record.adapter?.dispose?.()
      }
    })
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
    await fs.promises.rm(crateDir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

test('the launch probe fails a v2 HTTP-only MCP build because the RO-Crate proxy is stdio', async () => {
  const { probeAcpLaunchMcpSupport } = require('../lib/node/acp-launch-probe')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-pi-v2-http-'))
  const logPath = path.join(dir, 'mock-agent-log.jsonl')
  try {
    // A v2 build that mounts HTTP MCP servers but not stdio ones: it
    // advertises the transport, yet RocKIT's RO-Crate proxy is a stdio
    // server, so both the preflight probe and the runtime discriminator
    // must fail it.
    const result = await probeAcpLaunchMcpSupport({
      command: process.execPath,
      args: [MOCK_AGENT, 'v2-http-mcp', logPath],
      label: 'Pi ACP adapter (configured)',
    })
    assert.equal(result.supported, false)
    assert.match(result.reason, /negotiated ACP v2/)
    assert.match(result.reason, /does not advertise stdio MCP server support/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('Gemini compatibility probe accepts a v1 ACP handshake without an MCP advertisement', async () => {
  const { probeAcpLaunchMcpSupport } = require('../lib/node/acp-launch-probe')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-gemini-probe-'))
  try {
    const result = await probeAcpLaunchMcpSupport({
      command: process.execPath,
      args: [MOCK_AGENT, 'v1-no-mcp', path.join(dir, 'log.jsonl')],
      label: 'Gemini CLI',
    }, { requireMcpSupport: false })
    assert.deepEqual(result, { supported: true, wireVersion: 1 })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('a Gemini command without ACP is marked unavailable during detection', async () => {
  const service = new NativeAgentServiceImpl()
  service.detectProviderLaunch = () => ({
    command: process.execPath,
    args: ['--version'],
    provider: 'gemini',
    source: 'path',
    label: 'Gemini CLI',
  })
  const statuses = await service.applyGeminiLaunchProbe([
    { provider: 'gemini', label: 'Gemini CLI', available: true, detail: 'found' },
  ], true)
  assert.equal(statuses[0].available, false)
  assert.match(statuses[0].detail, /did not complete an ACP initialize handshake/)
})

test('deleting a stored chat while its writer is still starting fails the start and frees the name', async () => {
  await withService(async (service) => {
    const stored = {
      id: 'session-codex-delete-race',
      provider: 'codex',
      cwd: '/tmp/crate',
      title: 'Delete race chat',
      preview: 'old answer',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z',
      messageCount: 2,
      messages: [
        { id: 'm1', role: 'user', text: 'old question', createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 'm2', role: 'assistant', text: 'old answer', createdAt: '2026-01-01T00:00:01.000Z' },
      ],
    }
    fs.mkdirSync(service.sessionsRoot, { recursive: true })
    fs.writeFileSync(
      path.join(service.sessionsRoot, `${stored.id}.json`),
      JSON.stringify(stored),
    )
    fs.writeFileSync(
      path.join(service.historyRoot, 'sessions-index.json'),
      JSON.stringify([stored]),
    )

    // Hold the start inside its async launch validation, delete the stored
    // chat meanwhile, then let the start finish: it must not become a
    // writer over the deleted chat (which would resurrect the file).
    const originalCreateAdapter = service.createAdapter.bind(service)
    let resumeCreate
    let createCalls = 0
    service.createAdapter = async (provider, record) => {
      createCalls += 1
      if (createCalls === 1) {
        await new Promise((resolve) => {
          resumeCreate = resolve
        })
      }
      return originalCreateAdapter(provider, record)
    }
    const starting = service.startSession({
      provider: 'codex',
      cwd: '/tmp/crate',
      resumeSessionId: stored.id,
    })
    await service.deleteChatSession(stored.id)
    resumeCreate()
    await assert.rejects(starting, /was deleted while it was opening/)
    assert.equal(service.sessions.size, 0, 'no live record survived the failed start')
    assert.equal(service.storedChatWriters.has(stored.id), false, 'the name is free again')
    assert.equal(fs.existsSync(path.join(service.sessionsRoot, `${stored.id}.json`)), false)

    // A fresh open of the (now gone) stored id is just a new chat.
    const fresh = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    assert.notEqual(fresh.id, stored.id)
  })
})

test('a rename by stored id while the writer start is pending survives registration and close', async () => {
  await withService(async (service) => {
    const stored = {
      id: 'session-rename-while-starting',
      provider: 'codex',
      cwd: '/tmp/crate',
      title: 'Original title',
      preview: 'old answer',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z',
      messageCount: 2,
      messages: [
        { id: 'm1', role: 'user', text: 'old question', createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 'm2', role: 'assistant', text: 'old answer', createdAt: '2026-01-01T00:00:01.000Z' },
      ],
    }
    fs.mkdirSync(service.sessionsRoot, { recursive: true })
    fs.writeFileSync(
      path.join(service.sessionsRoot, `${stored.id}.json`),
      JSON.stringify(stored),
    )
    fs.writeFileSync(
      path.join(service.historyRoot, 'sessions-index.json'),
      JSON.stringify([stored]),
    )

    // Hold the reopen inside its async launch validation: the writer slot
    // is reserved synchronously, but no live record exists yet for a rename
    // by the stored id to sync.
    const originalCreateAdapter = service.createAdapter.bind(service)
    let resumeCreate
    service.createAdapter = async (provider, record) => {
      await new Promise((resolve) => {
        resumeCreate = resolve
      })
      return originalCreateAdapter(provider, record)
    }
    const starting = service.startSession({
      provider: 'codex',
      cwd: '/tmp/crate',
      resumeSessionId: stored.id,
    })
    const renamed = await service.renameChatSession(stored.id, 'Renamed while starting')
    assert.equal(renamed.title, 'Renamed while starting')
    resumeCreate()
    const writer = await starting
    assert.equal(writer.readOnly, undefined, 'the pending start became the writer')

    // The registration and the writer's first publish must keep the rename
    // instead of writing the pre-rename snapshot title back over it.
    const record = service.sessions.get(writer.id)
    assert.equal(record.title, 'Renamed while starting')
    assert.equal(service.readStoredSession(stored.id).title, 'Renamed while starting')

    // The closing persist keeps it too.
    await service.closeSession(writer.id)
    assert.equal(service.readStoredSession(stored.id).title, 'Renamed while starting')
    const listed = await service.listChatSessions()
    assert.equal(
      listed.find((entry) => entry.id === stored.id)?.title,
      'Renamed while starting',
    )
  })
})

test('a deleted or cleared chat whose pending reopen also fails its adapter creation is not returned read-only', async () => {
  for (const removal of ['delete', 'clear']) {
    await withService(async (service) => {
      const stored = {
        id: `session-reject-after-${removal}`,
        provider: 'codex',
        cwd: '/tmp/crate',
        title: 'Reject race chat',
        preview: 'old answer',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:01.000Z',
        messageCount: 2,
        messages: [
          { id: 'm1', role: 'user', text: 'old question', createdAt: '2026-01-01T00:00:00.000Z' },
          { id: 'm2', role: 'assistant', text: 'old answer', createdAt: '2026-01-01T00:00:01.000Z' },
        ],
      }
      fs.mkdirSync(service.sessionsRoot, { recursive: true })
      fs.writeFileSync(
        path.join(service.sessionsRoot, `${stored.id}.json`),
        JSON.stringify(stored),
      )
      fs.writeFileSync(
        path.join(service.historyRoot, 'sessions-index.json'),
        JSON.stringify([stored]),
      )

      // The reopen's adapter creation is gated, then rejects (a provider
      // that disappeared): the read-only fallback would normally keep the
      // saved chat readable, but the chat was deleted/cleared while the
      // start was still pending.
      let resumeCreate
      service.createAdapter = async () => {
        await new Promise((resolve) => {
          resumeCreate = resolve
        })
        throw new Error('claude-agent-acp is not available for embedded chat.')
      }
      const starting = service.startSession({
        provider: 'codex',
        cwd: '/tmp/crate',
        resumeSessionId: stored.id,
      })
      if (removal === 'delete') {
        await service.deleteChatSession(stored.id)
      } else {
        const removed = await service.clearChatSessions({ cwd: '/tmp/crate' })
        assert.equal(removed, 1, `the clear removed the stored chat (${removal})`)
      }
      resumeCreate()

      // Revocation wins over the read-only fallback: the deleted
      // transcript must not come back as a session.
      await assert.rejects(starting, /was deleted while it was opening/)
      assert.equal(service.sessions.size, 0, `no read-only ghost of the deleted transcript (${removal})`)
      assert.equal(service.storedChatWriters.has(stored.id), false, 'the name is free again')
      assert.equal(
        fs.existsSync(path.join(service.sessionsRoot, `${stored.id}.json`)),
        false,
        `the stored transcript stayed removed (${removal})`,
      )
    })
  }
})

test('a late send rejection after close neither persists nor notifies', async () => {
  await withService(async (service) => {
    const session = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    let rejectSend
    const adapter = fakeAdapter()
    adapter.send = () =>
      new Promise((resolve, reject) => {
        rejectSend = reject
      })
    service.sessions.get(session.id).adapter = adapter

    const events = []
    service.onDidChangeSession((event) => events.push(event))
    const sendPromise = service.sendMessage({ sessionId: session.id, text: 'hello' })
    await service.closeSession(session.id)
    const eventsAtClose = events.length

    // The send settles after the chat closed: its failure is returned to
    // the caller, but the revoked record must not persist the error into
    // the stored transcript nor fire events for the closed session.
    rejectSend(new Error('the agent died mid-turn'))
    const settled = await sendPromise
    assert.match(settled.lastError, /the agent died mid-turn/)
    assert.equal(events.length, eventsAtClose, 'no session event for the closed record')
    assert.equal(service.sessions.size, 0)
    const stored = service.readStoredSession(session.id)
    assert.ok(stored, 'closing kept the stored chat')
    assert.equal(
      stored.messages.some((message) => message.role === 'error'),
      false,
      'the late failure never reached the stored transcript',
    )
    assert.equal(adapter.disposed, true)
  })
})

test("a late callback after close cannot overwrite the new writer's transcript", async () => {
  await withService(async (service) => {
    // Writer 1 opens a stored chat and sends a message.
    const first = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    service.sessions.get(first.id).adapter = fakeAdapter()
    await service.sendMessage({ sessionId: first.id, text: 'first message' })
    const storedId = first.storedChatId ?? first.id
    const closedRecord = service.sessions.get(first.id)
    await service.closeSession(first.id)

    // A later open of the same stored chat becomes the writer and sends.
    const second = await service.startSession({
      provider: 'codex',
      cwd: '/tmp/crate',
      resumeSessionId: storedId,
    })
    assert.equal(second.storedChatId, storedId)
    assert.notEqual(second.id, first.id, 'the reopen has its own live identity')
    service.sessions.get(second.id).adapter = fakeAdapter()
    await service.sendMessage({ sessionId: second.id, text: 'second message' })

    // The closed record's late callback fires while the new writer owns
    // the slot: the stale snapshot must not resurrect over it.
    const events = []
    service.onDidChangeSession((event) => events.push(event))
    service.publish(closedRecord)
    assert.equal(events.length, 0, 'no event for the revoked record')
    const stored = service.readStoredSession(storedId)
    assert.ok(stored)
    assert.equal(
      stored.messages.some((message) => message.text === 'second message'),
      true,
      "the new writer's transcript is intact",
    )
    assert.equal(
      stored.messages.filter((message) => message.role === 'user').length,
      2,
      'both sent turns are the stored conversation',
    )
  })
})

test('deleting an open chat prevents resurrection by late callbacks', async () => {
  await withService(async (service) => {
    const session = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    let rejectSend
    const adapter = fakeAdapter()
    adapter.send = () =>
      new Promise((resolve, reject) => {
        rejectSend = reject
      })
    service.sessions.get(session.id).adapter = adapter
    const sendPromise = service.sendMessage({ sessionId: session.id, text: 'hello' })
    const record = service.sessions.get(session.id)

    await service.deleteChatSession(session.id)
    assert.equal(
      fs.existsSync(path.join(service.sessionsRoot, `${session.id}.json`)),
      false,
      'the stored file is gone',
    )

    // Late callbacks of the disposed adapter: a direct publish and the
    // settling send rejection. Neither may re-create the deleted chat.
    const events = []
    service.onDidChangeSession((event) => events.push(event))
    service.publish(record)
    rejectSend(new Error('gone'))
    await sendPromise
    assert.equal(events.length, 0)
    assert.equal(
      fs.existsSync(path.join(service.sessionsRoot, `${session.id}.json`)),
      false,
      'the deleted chat was not resurrected',
    )
    assert.equal((await service.listChatSessions({ cwd: '/tmp/crate' })).length, 0)
  })
})

test('clearing chat history prevents resurrection by late callbacks', async () => {
  await withService(async (service) => {
    const first = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    service.sessions.get(first.id).adapter = fakeAdapter()
    await service.sendMessage({ sessionId: first.id, text: 'one' })
    const second = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    service.sessions.get(second.id).adapter = fakeAdapter()
    await service.sendMessage({ sessionId: second.id, text: 'two' })
    const records = [service.sessions.get(first.id), service.sessions.get(second.id)]

    const cleared = await service.clearChatSessions({ cwd: '/tmp/crate' })
    assert.equal(cleared, 2)
    for (const record of records) {
      assert.equal(
        fs.existsSync(path.join(service.sessionsRoot, `${record.storedId ?? record.session.id}.json`)),
        false,
      )
    }

    const events = []
    service.onDidChangeSession((event) => events.push(event))
    for (const record of records) {
      service.publish(record)
    }
    assert.equal(events.length, 0)
    for (const record of records) {
      assert.equal(
        fs.existsSync(path.join(service.sessionsRoot, `${record.storedId ?? record.session.id}.json`)),
        false,
        'a cleared chat was not resurrected',
      )
    }
    assert.equal((await service.listChatSessions({ cwd: '/tmp/crate' })).length, 0)
  })
})

test('closing a chat keeps the real transcript, finalized', async () => {
  await withService(async (service) => {
    const session = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    const adapter = fakeAdapter()
    // Like the real AcpAgentAdapter, disposal finalizes the streaming
    // state of the live transcript in memory.
    adapter.dispose = () => {
      adapter.disposed = true
      for (const message of session.messages) {
        message.streaming = false
      }
    }
    service.sessions.get(session.id).adapter = adapter
    await service.sendMessage({ sessionId: session.id, text: 'real question' })
    const record = service.sessions.get(session.id)
    record.session.messages.push({
      id: 'streaming-tail',
      role: 'assistant',
      text: 'partial answer',
      createdAt: new Date().toISOString(),
      streaming: true,
    })
    service.publish(record)

    await service.closeSession(session.id)
    const stored = service.readStoredSession(session.id)
    assert.ok(stored, 'the stored chat survives the close')
    assert.equal(
      stored.messages.some((message) => message.role === 'user' && message.text === 'real question'),
      true,
      'the real conversation is kept',
    )
    const tail = stored.messages.find((message) => message.id === 'streaming-tail')
    assert.ok(tail)
    assert.equal(tail.text, 'partial answer', 'the streamed partial answer is kept')
    assert.equal(tail.streaming, false, 'the closed transcript is finalized, not mid-stream')

    // Renaming the closed chat still works on the stored file, and a late
    // callback of the closed record still changes nothing.
    const renamed = await service.renameChatSession(session.id, 'Renamed after close')
    assert.equal(renamed.title, 'Renamed after close')
    const events = []
    service.onDidChangeSession((event) => events.push(event))
    service.publish(record)
    assert.equal(events.length, 0)
    assert.equal(service.readStoredSession(session.id).title, 'Renamed after close')
  })
})

test('a late sign-in completion after close is ignored', async () => {
  await withService(async (service) => {
    const session = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    let resolveAuth
    const adapter = fakeAdapter()
    adapter.authenticate = () =>
      new Promise((resolve) => {
        resolveAuth = resolve
      })
    service.sessions.get(session.id).adapter = adapter
    // A sign-in resolves the credentials error that offered it; arm that
    // state so the success path would publish when the promise settles.
    const record = service.sessions.get(session.id)
    record.session.status = 'error'
    record.session.lastError = 'Authentication required'

    const authPromise = service.authenticate(session.id)
    await service.closeSession(session.id)
    const events = []
    service.onDidChangeSession((event) => events.push(event))

    resolveAuth()
    await authPromise
    assert.equal(events.length, 0, 'the late sign-in completion fired no event')
    assert.equal(service.sessions.size, 0)
  })
})

test('deleting a resumed chat through its live id removes the stored identity', async () => {
  await withService(async (service) => {
    // One stored chat on disk, then closed.
    const stored = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    service.sessions.get(stored.id).adapter = fakeAdapter()
    await service.sendMessage({ sessionId: stored.id, text: 'stored turn' })
    await service.closeSession(stored.id)

    // Reopened: a live record whose stored identity differs from its live
    // id, persisting the same stored chat.
    const reopened = await service.startSession({
      provider: 'codex',
      cwd: '/tmp/crate',
      resumeSessionId: stored.id,
    })
    assert.notEqual(reopened.id, stored.id)
    assert.equal(reopened.storedChatId, stored.id)

    // Deleting through the LIVE id (a widget deleting the chat it shows)
    // must remove the stored chat itself — the index entry and the stored
    // transcript file — not a nonexistent live-id file that leaves the
    // stored JSON on disk.
    await service.deleteChatSession(reopened.id)
    assert.equal(
      fs.existsSync(path.join(service.sessionsRoot, `${stored.id}.json`)),
      false,
      'the stored transcript file is gone',
    )
    assert.equal(
      fs.existsSync(path.join(service.sessionsRoot, `${reopened.id}.json`)),
      false,
      'no live-id file was left behind either',
    )
    assert.equal(service.sessions.has(reopened.id), false, 'the live record is gone')
    assert.equal((await service.listChatSessions({ cwd: '/tmp/crate' })).length, 0)

    // The stored id cannot be reopened as the deleted chat: an explicit
    // resume of it rejects — it must never silently open a new blank chat
    // under the deleted chat's identity — and no new stored chat appears.
    await assert.rejects(
      service.startSession({
        provider: 'codex',
        cwd: '/tmp/crate',
        resumeSessionId: stored.id,
      }),
      (error) => {
        assert.match(error.message, /no longer exists/)
        return true
      },
    )
    assert.equal(
      fs.existsSync(path.join(service.sessionsRoot, `${stored.id}.json`)),
      false,
      'the deleted transcript never comes back',
    )
    assert.equal((await service.listChatSessions({ cwd: '/tmp/crate' })).length, 0)
  })
})

test('clearing chat history removes closed chats transcript files too', async () => {
  await withService(async (service) => {
    const first = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    service.sessions.get(first.id).adapter = fakeAdapter()
    await service.sendMessage({ sessionId: first.id, text: 'one' })
    await service.closeSession(first.id)
    const second = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    service.sessions.get(second.id).adapter = fakeAdapter()
    await service.sendMessage({ sessionId: second.id, text: 'two' })
    await service.closeSession(second.id)

    // Both chats are closed: no live records exist for them, only stored
    // files and index entries.
    assert.equal(service.sessions.size, 0)
    assert.equal(fs.existsSync(path.join(service.sessionsRoot, `${first.id}.json`)), true)
    assert.equal(
      fs.existsSync(path.join(service.sessionsRoot, `${second.id}.json`)),
      true,
    )

    const cleared = await service.clearChatSessions({ cwd: '/tmp/crate' })
    assert.equal(cleared, 2)
    // The transcript files of closed chats are removed as well, not just
    // their index entries: cleared history must not stay on disk,
    // reopenable through a resume and re-indexed by a later write.
    assert.equal(
      fs.existsSync(path.join(service.sessionsRoot, `${first.id}.json`)),
      false,
      'the first closed chat file is gone',
    )
    assert.equal(
      fs.existsSync(path.join(service.sessionsRoot, `${second.id}.json`)),
      false,
      'the second closed chat file is gone',
    )
    assert.equal((await service.listChatSessions({ cwd: '/tmp/crate' })).length, 0)
  })
})

test('closing the writer after a stored-id rename keeps the new title', async () => {
  await withService(async (service) => {
    const stored = await service.startSession({ provider: 'codex', cwd: '/tmp/crate' })
    service.sessions.get(stored.id).adapter = fakeAdapter()
    await service.sendMessage({ sessionId: stored.id, text: 'hello' })
    await service.closeSession(stored.id)

    // Reopened under a live id that differs from the stored one.
    const reopened = await service.startSession({
      provider: 'codex',
      cwd: '/tmp/crate',
      resumeSessionId: stored.id,
    })
    service.sessions.get(reopened.id).adapter = fakeAdapter()

    // Renaming through the STORED id (the id the history listing shows)
    // while the reopened writer is live: the session map is keyed by live
    // ids, so the rename must still reach the open writer's record.
    const renamed = await service.renameChatSession(stored.id, 'Renamed while open')
    assert.equal(renamed.title, 'Renamed while open')
    assert.equal(
      service.sessions.get(reopened.id).title,
      'Renamed while open',
      "the live writer's title stays in sync",
    )

    // The closing writer's sanctioned final persist must keep the rename,
    // not restore the title captured when the chat was reopened.
    await service.closeSession(reopened.id)
    const after = service.readStoredSession(stored.id)
    assert.ok(after, 'the stored chat survives the close')
    assert.equal(after.title, 'Renamed while open')
    assert.equal(
      (await service.listChatSessions({ cwd: '/tmp/crate' }))[0].title,
      'Renamed while open',
    )
  })
})
