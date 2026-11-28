const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { NativeAgentServiceImpl } = require('../lib/node/native-agent-service-impl')
const { AcpAgentAdapter } = require('../lib/node/acp-agent-adapter')

const MOCK_AGENT = path.join(__dirname, 'fixtures', 'mock-acp-agent.js')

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
  const service = new NativeAgentServiceImpl()
  service.historyRoot = dir
  service.sessionsRoot = path.join(dir, 'sessions')
  service.promptHistoryPath = path.join(dir, 'prompt-history.json')
  try {
    return await run(service)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function fakeAdapter(behavior = {}) {
  return {
    sentTexts: [],
    disposed: false,
    shutdownDisposed: false,
    permissionAnswers: [],
    authenticated: 0,
    async send(text) {
      this.sentTexts.push(text)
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
    adapter.send = async (text) => {
      calls += 1
      if (calls === 1) {
        throw stoppedError
      }
      adapter.sentTexts.push(text)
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

test('provider statuses cover all eight IDs; Codex is bundled', async () => {
  await withService(async (service) => {
    const statuses = await service.listAcpProviders()
    assert.equal(statuses.length, 8)
    assert.deepEqual(
      statuses.map((status) => status.provider),
      ['codex', 'claude', 'opencode', 'gemini', 'qwen', 'deepseek', 'zcode', 'pi'],
    )
    assert.equal(statuses.find((status) => status.provider === 'codex').available, true)
    const refreshed = await service.refreshAcpProviders()
    assert.equal(refreshed.length, 8)
  })
})

test('starting a chat with an undetected provider fails with its install hint', async () => {
  await withService(async (service) => {
    await assert.rejects(
      service.startSession({ provider: 'zcode', cwd: '/tmp/crate' }),
      /ZCode is not available for embedded chat\..*zcode-acp-server/,
    )
    // Claude embedded chat now requires the installed ACP adapter, not the
    // Claude CLI or a ~/.claude settings folder.
    await assert.rejects(
      service.startSession({ provider: 'claude', cwd: '/tmp/crate' }),
      /Claude is not available for embedded chat\..*claude-agent-acp/,
    )
  })
})

test('starting a chat with an installed but blocked provider fails with the blocker', async () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-zcode-acp-'))
  const zcodeAcp = path.join(binDir, 'zcode-acp-server')
  fs.writeFileSync(zcodeAcp, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const previousPath = process.env.PATH
  process.env.PATH = `${binDir}:${previousPath}`
  try {
    await withService(async (service) => {
      // The entry point is detected, but the backend cannot run without
      // the proprietary ZCode CLI: the same blocker the availability scan
      // reports, enforced by the launch path too.
      await assert.rejects(
        service.startSession({ provider: 'zcode', cwd: '/tmp/crate' }),
        /ZCode is not enabled for embedded chat: .*ZCode desktop app/,
      )
      const statuses = await service.listAcpProviders()
      const zcode = statuses.find((status) => status.provider === 'zcode')
      assert.equal(zcode.available, false)
      assert.match(zcode.detail, /embedded chat is disabled/)
    })
  } finally {
    process.env.PATH = previousPath
    fs.rmSync(binDir, { recursive: true, force: true })
  }
})

test('a configured Pi adapter is the accepted opt-in and arms the runtime MCP check', async () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-pi-acp-'))
  const piBin = path.join(binDir, 'pi')
  const adapterBin = path.join(binDir, 'pi-acp-forwarding')
  fs.writeFileSync(piBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  fs.writeFileSync(adapterBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const previousPath = process.env.PATH
  const previousAdapter = process.env.ROCKIT_ACP_PI_ADAPTER
  process.env.PATH = `${binDir}:${previousPath}`
  try {
    await withService(async (service) => {
      // Without the opt-in, a stock PATH-detected pi-acp stays blocked by
      // the same rule the availability scan reports.
      const stockAcp = path.join(binDir, 'pi-acp')
      fs.writeFileSync(stockAcp, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      await assert.rejects(
        service.startSession({ provider: 'pi', cwd: '/tmp/crate' }),
        /Pi Coding Agent is not enabled for embedded chat: .*does not wire them to the Pi agent/,
      )
      fs.rmSync(stockAcp)

      // With the explicit opt-in, the configured adapter launches through
      // the shared client with the connect-time MCP verification armed.
      process.env.ROCKIT_ACP_PI_ADAPTER = adapterBin
      const session = await service.startSession({ provider: 'pi', cwd: '/tmp/crate' })
      const adapter = service.sessions.get(session.id).adapter
      assert.equal(adapter.launchConfig.command, adapterBin)
      assert.deepEqual(adapter.launchConfig.args, [])
      assert.equal(adapter.launchConfig.requireSessionMcpServers, true)

      const statuses = await service.listAcpProviders()
      const pi = statuses.find((status) => status.provider === 'pi')
      assert.equal(pi.available, true)
      assert.match(pi.detail, /configured entry point/)
      assert.match(pi.detail, /discovered but unverified/)
    })
  } finally {
    process.env.PATH = previousPath
    if (previousAdapter === undefined) {
      delete process.env.ROCKIT_ACP_PI_ADAPTER
    } else {
      process.env.ROCKIT_ACP_PI_ADAPTER = previousAdapter
    }
    fs.rmSync(binDir, { recursive: true, force: true })
  }
})

test('claude launches through the shared ACP client once its adapter is detected', async () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-claude-acp-'))
  const claudeAcp = path.join(binDir, 'claude-agent-acp')
  fs.writeFileSync(claudeAcp, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const previousPath = process.env.PATH
  process.env.PATH = `${binDir}:${previousPath}`
  try {
    await withService(async (service) => {
      const session = await service.startSession({ provider: 'claude', cwd: '/tmp/crate' })
      const adapter = service.sessions.get(session.id).adapter
      assert.equal(adapter.launchConfig.command, claudeAcp)
      assert.deepEqual(adapter.launchConfig.args, [])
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
      assert.equal(resumed.id, 'session-claude-legacy')
      assert.equal(resumed.messages.length, 2, 'legacy Claude history stays readable')
      const resumedRecord = service.sessions.get(resumed.id)
      assert.equal(resumedRecord.providerSessionId, undefined)
      assert.equal(
        resumedRecord.adapter.restoredContextPending,
        true,
        'the transcript fallback is armed for the next prompt',
      )
    })
  } finally {
    process.env.PATH = previousPath
    fs.rmSync(binDir, { recursive: true, force: true })
  }
})

test('starting a chat with a locally detected provider uses the detected entry point', async () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-acp-detect-'))
  const opencode = path.join(binDir, 'opencode')
  fs.writeFileSync(opencode, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const previousPath = process.env.PATH
  process.env.PATH = `${binDir}:${previousPath}`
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
    assert.equal(resumed.id, 'session-codex-legacy')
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
  await withService(async (service) => {    const legacyClaude = {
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
    assert.equal(resumed.id, 'session-opencode-new')
    assert.equal(resumed.messages.length, 2)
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

    // No claude-agent-acp on PATH: the chat still opens, read-only.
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
    assert.equal(resumed.id, stored.id)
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
    assert.match(afterSend.lastError, /Claude is not available for embedded chat\..*claude-agent-acp/)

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

    // A sign-in completing while a later send owns the session (the error
    // state is still current but the adapter is busy) stays unresolved.
    const busy = fakeAdapter()
    let resolveBusyAuth
    busy.authenticate = () => new Promise((resolve) => { resolveBusyAuth = resolve })
    busy.isBusy = () => true
    service.sessions.get(session.id).adapter = busy
    session.status = 'error'
    session.lastError = 'Authentication required.'
    const busyAuth = service.authenticate(session.id)
    resolveBusyAuth()
    const busyResult = await busyAuth
    assert.equal(busyResult.status, 'error', 'the busy session is not marked ready')
    assert.equal(busyResult.lastError, 'Authentication required.')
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
    adapter.send = async (text) => {
      calls += 1
      if (calls === 1) {
        throw stoppedError
      }
      adapter.sentTexts.push(text)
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

      // Inspect the retry input on the wire: the restored transcript must
      // carry the real stored conversation only. The never-dispatched
      // prompt must not be replayed inside it.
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
      const storedAfterRetry = service.readStoredSession(resumed.id)
      assert.equal(
        storedAfterRetry.messages.filter(
          (message) => message.role === 'user' && message.text === 'try me',
        ).length,
        1,
        'exactly the sent retry is persisted',
      )
      await service.closeSession(resumed.id)
    })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(crateDir, { recursive: true, force: true })
  }
})
