const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { AcpAgentAdapter } = require('../lib/node/acp-agent-adapter')

const MOCK_AGENT = path.join(__dirname, 'fixtures', 'mock-acp-agent.js')

function makeRecord(cwd, overrides = {}) {
  const session = {
    id: 'rockit-session',
    provider: 'codex',
    cwd,
    status: 'running',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    messages: [],
  }
  const record = { session }
  return Object.assign(record, overrides)
}

const MCP_SERVER = {
  name: 'rocrate',
  command: '/mock/rocrate mcp server',
  args: ['--stdio'],
  env: { ROCKIT_MCP: '1' },
}

function mockLaunch(mode, logPath, overrides = {}) {
  return Object.assign(
    {
      command: process.execPath,
      args: [MOCK_AGENT, mode, logPath],
      label: 'mock ACP agent',
    },
    overrides,
  )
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) {
      return true
    }
    await sleep(25)
  }
  assert.ok(predicate(), `timed out waiting for ${label}`)
  return false
}

function isDead(pid) {
  try {
    process.kill(pid, 0)
    return false
  } catch {
    return true
  }
}

/** Dispose the adapter and wait until every mock process it spawned is gone. */
async function shutdown(adapter, logPath) {
  adapter.dispose()
  const pids = [...new Set(readLog(logPath).map((entry) => entry.pid))]
  await waitFor(() => pids.every(isDead), 'mock agent processes to exit')
}

/** Disposable fixture: a log file plus a real working directory with spaces. */
async function withTempLog(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-acp-test-'))
  const logPath = path.join(dir, 'mock-agent-log.jsonl')
  // The crate-style working directory intentionally contains spaces.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit acp fixture '))
  try {
    return await run(logPath, cwd)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(cwd, { recursive: true, force: true })
  }
}

function errorMessages(record) {
  return record.session.messages.filter((message) => message.role === 'error')
}

test('v2 peer: start, stream, complete, and close through a real subprocess', async () => {
  await withTempLog(async (logPath, cwd) => {
    let published = 0
    const record = makeRecord(cwd, { mcpServer: MCP_SERVER })
    const adapter = new AcpAgentAdapter(mockLaunch('v2', logPath), record, () => published++)

    await adapter.send('hello')
    // v2 answers the prompt on insertion; completion arrives asynchronously
    // as the idle state update.
    await waitFor(() => record.session.status === 'ready', 'v2 turn completion')

    assert.equal(adapter.negotiatedVersion, 2)
    assert.equal(record.session.status, 'ready')
    const assistant = record.session.messages.find((message) => message.role === 'assistant')
    assert.equal(assistant.text, 'Hello, world')
    assert.equal(assistant.streaming, false)
    assert.equal(
      record.session.messages.filter((message) => message.role === 'activity').length,
      1,
      'one tool call activity',
    )
    assert.equal(errorMessages(record).length, 0)
    assert.ok(published > 0)

    const initialize = received(logPath, 'initialize')[0]
    assert.equal(initialize.params.protocolVersion, 2)
    assert.equal(initialize.params.info.name, 'rockit')
    const sessionNew = received(logPath, 'session/new')[0]
    assert.equal(sessionNew.params.cwd, cwd)
    assert.ok(record.providerSessionId.includes('spaced'), 'cwd with spaces reached the agent')
    const mcpServer = sessionNew.params.mcpServers[0]
    assert.equal(mcpServer.type, 'stdio')
    assert.equal(mcpServer.name, 'rocrate')
    assert.equal(mcpServer.command, '/mock/rocrate mcp server')
    assert.deepEqual(mcpServer.env, [{ name: 'ROCKIT_MCP', value: '1' }])
    assert.equal(sessionNew.params.systemPrompt.mode, 'append')

    await shutdown(adapter, logPath)
    assert.ok(
      received(logPath, 'session/close').length >= 1,
      'protocol close was sent before process cleanup',
    )
  })
})

test('v1-only peer: fresh v1 connection negotiates down and completes turns', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd, { mcpServer: MCP_SERVER })
    const adapter = new AcpAgentAdapter(mockLaunch('v1', logPath), record, () => {})

    await adapter.send('hello')

    assert.equal(adapter.negotiatedVersion, 1)
    assert.equal(record.session.status, 'ready')
    const assistant = record.session.messages.find((message) => message.role === 'assistant')
    assert.equal(assistant.text, 'Hello', 'v1 chunks without messageId merge into one message')
    assert.equal(assistant.streaming, false)
    const activity = record.session.messages.find((message) => message.role === 'activity')
    assert.equal(activity.text, 'Tool: Reading crate')

    const initializes = received(logPath, 'initialize')
    assert.equal(initializes.length, 2, 'v2 request first, then a fresh v1 connection')
    assert.equal(initializes[0].params.protocolVersion, 2)
    assert.equal(initializes[1].params.protocolVersion, 1)
    assert.equal(initializes[1].params.clientInfo.name, 'rockit')
    assert.ok(initializes[1].params.clientCapabilities !== undefined)
    const logPids = [...new Set(readLog(logPath).map((entry) => entry.pid))]
    assert.equal(logPids.length, 2, 'the v1 retry used a fresh process')
    await waitFor(() => isDead(logPids[0]), 'down-negotiated connection release')
    assert.equal(logPids[1], readLog(logPath).slice(-1)[0].pid, 'session ran on the v1 connection')
    await shutdown(adapter, logPath)

    const sessionNew = received(logPath, 'session/new')[0]
    assert.equal(sessionNew.params.mcpServers[0].type, undefined, 'v1 stdio servers carry no type')
    assert.equal(sessionNew.params.systemPrompt.mode, 'append')
    assert.ok(record.providerSessionId.includes('spaced'))
  })
})

test('v2 peer that rejects v2 still connects over v1', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('reject-v2', logPath), record, () => {})
    await adapter.send('hello')
    assert.equal(adapter.negotiatedVersion, 1)
    assert.equal(record.session.status, 'ready')
    const initializes = received(logPath, 'initialize')
    assert.equal(initializes[0].params.protocolVersion, 2)
    assert.equal(initializes[1].params.protocolVersion, 1)
    await shutdown(adapter, logPath)
  })
})

test('launches requiring session MCP servers fail closed against a non-advertising v1 peer', async () => {
  await withTempLog(async (logPath, cwd) => {
    // The stock pi-acp shape: the peer answers initialize and session setup
    // would succeed, but it advertises mcpCapabilities.http:false, so the
    // servers passed in session setup would silently never reach the agent.
    const record = makeRecord(cwd, { mcpServer: MCP_SERVER })
    const adapter = new AcpAgentAdapter(
      mockLaunch('v1-no-mcp', logPath, { requireSessionMcpServers: true }),
      record,
      () => {},
    )

    await assert.rejects(adapter.send('hello'), /does not advertise MCP server support/)

    // Fail-closed before the session: the peer saw initialize (twice, for
    // the v2-then-v1 negotiation dance) but never session/new or a prompt.
    assert.equal(received(logPath, 'initialize').length, 2)
    assert.equal(received(logPath, 'session/new').length, 0, 'no session was set up')
    assert.equal(received(logPath, 'session/prompt').length, 0, 'no prompt was ever sent')
    await shutdown(adapter, logPath)
  })
})

test('launches requiring session MCP servers proceed against an advertising v1 peer', async () => {
  await withTempLog(async (logPath, cwd) => {
    // The MCP-forwarding pi-acp build shape: mcpCapabilities.http:true.
    const record = makeRecord(cwd, { mcpServer: MCP_SERVER })
    const adapter = new AcpAgentAdapter(
      mockLaunch('v1-mcp', logPath, { requireSessionMcpServers: true }),
      record,
      () => {},
    )

    await adapter.send('hello')

    assert.equal(adapter.negotiatedVersion, 1)
    assert.equal(record.session.status, 'ready')
    assert.equal(received(logPath, 'session/new').length, 1)
    assert.equal(received(logPath, 'session/prompt').length, 1)
    await shutdown(adapter, logPath)
  })
})

test('launches requiring session MCP servers fail closed against a v2 peer without the mcp capability', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd, { mcpServer: MCP_SERVER })
    const adapter = new AcpAgentAdapter(
      mockLaunch('v2-no-mcp', logPath, { requireSessionMcpServers: true }),
      record,
      () => {},
    )

    await assert.rejects(adapter.send('hello'), /does not advertise MCP server support/)
    assert.equal(received(logPath, 'session/new').length, 0, 'no session was set up')
    await shutdown(adapter, logPath)
  })
})

test('v1 cancellation resolves when the prompt response reports cancelled', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('v1', logPath), record, () => {})
    const sent = adapter.send('hold please')
    await waitFor(() => received(logPath, 'session/prompt').length === 1, 'v1 prompt request')
    await waitFor(
      () => record.session.messages.some((message) => message.role === 'assistant'),
      'streamed v1 chunks',
    )
    await adapter.cancel()
    await sent
    assert.equal(record.session.status, 'ready')
    assert.equal(errorMessages(record).length, 0)
    await shutdown(adapter, logPath)
  })
})

test('v2 cancellation resolves on the idle acknowledgement', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('v2', logPath), record, () => {})
    const sent = adapter.send('hold please')
    await waitFor(() => received(logPath, 'session/prompt').length === 1, 'v2 prompt request')
    await adapter.cancel()
    await sent
    assert.equal(record.session.status, 'ready')
    assert.equal(record.session.messages.some((m) => m.role === 'error'), false)
    await shutdown(adapter, logPath)
  })
})

test('startup failure is reported once with the launch error', async () => {
  const record = makeRecord('/tmp')
  const adapter = new AcpAgentAdapter(
    mockLaunch('v2', '/dev/null', { command: '/nonexistent/rockit-mock-agent' }),
    record,
    () => {},
  )
  await assert.rejects(adapter.send('hello'), /failed to start: spawn .*ENOENT/)
  assert.equal(errorMessages(record).length, 0, 'the service layer reports startup failures once')
})

test('session setup failure surfaces the agent error', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('fail-session-new', logPath), record, () => {})
    await assert.rejects(adapter.send('hello'), /session setup failed/)
    assert.equal(received(logPath, 'session/new').length, 1)
    await shutdown(adapter, logPath)
  })
})

test('v2 process exit during a turn fails the session', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('exit-during-turn', logPath), record, () => {})
    await adapter.send('hello')
    await waitFor(() => record.session.status === 'error', 'error status after process exit')
    assert.match(record.session.lastError, /exited \(code=3/)
    const assistant = record.session.messages.find((message) => message.role === 'assistant')
    assert.equal(assistant.streaming, false, 'streaming finalized on process exit')
    adapter.dispose()
  })
})

test('v1 process exit during a turn records exactly one error', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('v1-exit-during-turn', logPath), record, () => {})
    await assert.rejects(adapter.send('hello'), /exited \(code=3/)
    assert.equal(record.session.status, 'error')
    assert.equal(errorMessages(record).length, 1, 'runtime failure is not duplicated')
    assert.match(record.session.lastError, /exited \(code=3/)
    adapter.dispose()
  })
})

test('v1 peer without close capability is still killed on dispose', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('v1-no-close', logPath), record, () => {})
    await adapter.send('hello')
    await shutdown(adapter, logPath)
    assert.equal(received(logPath, 'session/close').length, 0)
  })
})

test('v1 peer without resume capability falls back to a new session and transcript restore', async () => {
  await withTempLog(async (logPath, cwd) => {
    const session = makeRecord(cwd).session
    session.messages.push(
      { id: 'm1', role: 'user', text: 'earlier question', createdAt: new Date().toISOString() },
      { id: 'm2', role: 'assistant', text: 'earlier answer', createdAt: new Date().toISOString() },
    )
    const record = { session, providerSessionId: 'sess-prev' }
    const adapter = new AcpAgentAdapter(mockLaunch('v1-no-resume', logPath), record, () => {})
    await adapter.send('hello again')
    assert.equal(received(logPath, 'session/resume').length, 0, 'resume is capability-gated in v1')
    assert.equal(received(logPath, 'session/new').length, 1)
    const prompt = received(logPath, 'session/prompt')[0]
    assert.match(prompt.params.prompt[0].text, /<restored_chat_transcript>/)
    assert.match(prompt.params.prompt[0].text, /Newest user message:\nhello again/)
    await shutdown(adapter, logPath)
  })
})

test('v2 resume falls back to a new session when the provider session is gone', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd, { providerSessionId: 'gone-session' })
    const adapter = new AcpAgentAdapter(mockLaunch('v2', logPath), record, () => {})
    await adapter.send('hello')
    await waitFor(() => record.session.status === 'ready', 'turn completion after resume fallback')
    assert.equal(received(logPath, 'session/resume').length, 1)
    assert.equal(received(logPath, 'session/new').length, 1)
    assert.equal(record.session.status, 'ready')
    assert.notEqual(record.providerSessionId, 'gone-session')
    await shutdown(adapter, logPath)
  })
})

test('v1 resume reuses the stored provider session id', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd, { providerSessionId: 'sess-prev' })
    const adapter = new AcpAgentAdapter(mockLaunch('v1', logPath), record, () => {})
    await adapter.send('hello')
    const resume = received(logPath, 'session/resume')[0]
    assert.equal(resume.params.sessionId, 'sess-prev')
    assert.equal(received(logPath, 'session/new').length, 0)
    assert.equal(record.providerSessionId, 'sess-prev')
    await shutdown(adapter, logPath)
  })
})

test('permission round trip through a real subprocess', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('request-permission', logPath), record, () => {})
    await adapter.send('hello')
    await waitFor(
      () => record.session.pendingPermission?.options?.length === 3,
      'permission request surfaced',
    )
    const permission = record.session.pendingPermission
    assert.deepEqual(
      permission.options.map((option) => option.name),
      ['Allow once', 'Always allow', 'Reject'],
    )
    adapter.respondToPermission('once')
    await waitFor(() => record.session.status === 'ready', 'turn completion after approval')
    assert.equal(record.session.pendingPermission, undefined)
    const assistant = record.session.messages.find((message) => message.role === 'assistant')
    assert.equal(assistant.text, 'Hello, world')
    await shutdown(adapter, logPath)
  })
})

test('declining the permission cancels the turn without an error', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('request-permission', logPath), record, () => {})
    await adapter.send('hello')
    await waitFor(
      () => record.session.pendingPermission !== undefined,
      'permission request surfaced',
    )
    adapter.respondToPermission()
    await waitFor(() => record.session.status === 'ready', 'turn cancelled')
    assert.equal(errorMessages(record).length, 0)
    await shutdown(adapter, logPath)
  })
})

test('authentication failures append the provider sign-in instructions', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(
      mockLaunch('auth-error', logPath, {
        loginInstructions: 'Sign in to OpenCode with `opencode auth login` in a terminal.',
      }),
      record,
      () => {},
    )
    await assert.rejects(adapter.send('hello'), (error) => {
      assert.match(error.message, /Authentication required/)
      assert.match(error.message, /opencode auth login/)
      return true
    })
    await shutdown(adapter, logPath)
  })
})
