const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { AcpAgentAdapter } = require('../lib/node/acp-agent-adapter')

const MOCK_AGENT = path.join(__dirname, 'fixtures', 'mock-acp-agent.js')

test('model choices come from ACP and switching uses the reported config id', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('v2-models', logPath), record, () => {})
    try {
      await adapter.loadModelOptions()
      assert.deepEqual(record.session.model, {
        configId: 'language-model', currentValue: 'sonnet',
        options: [{ value: 'sonnet', name: 'Sonnet' }, { value: 'opus', name: 'Opus' }],
      })
      await adapter.setModel('opus')
      assert.equal(record.session.model.currentValue, 'opus')
      assert.deepEqual(record.session.effort.options.map((option) => option.name), ['High', 'Max'])
      const request = received(logPath, 'session/set_config_option')[0]
      assert.match(request.params.sessionId, /^mock-\d+-spaced$/)
      assert.equal(request.params.configId, 'language-model')
      assert.equal(request.params.value, 'opus')
      assert.equal(request.params.type, 'id')
      await adapter.setEffort('max')
      assert.equal(record.session.effort.currentValue, 'max')
      const effortRequest = received(logPath, 'session/set_config_option')[1]
      assert.equal(effortRequest.params.configId, 'effort')
      assert.equal(effortRequest.params.value, 'max')
      await assert.rejects(adapter.setModel('unknown'), /no longer offered/)
    } finally {
      await shutdown(adapter, logPath)
    }
  })
})

test('a provider default with a named model resolves to that model in the picker', () => {
  const record = makeRecord('/tmp/crate')
  const adapter = new AcpAgentAdapter(mockLaunch('v2-models', '/tmp/unused'), record, () => {})
  adapter.updateModelOptions([{
    configId: 'model', category: 'model', currentValue: 'default',
    options: [
      { value: 'default', name: 'Default (recommended)', description: 'Opus' },
      { value: 'opus', name: 'Opus 5.5' },
      { value: 'sonnet', name: 'Sonnet 5.5' },
    ],
  }])
  assert.equal(record.session.model.currentValue, 'opus')
  assert.deepEqual(record.session.model.options.map((option) => option.name), ['Opus 5.5', 'Sonnet 5.5'])
})

test('a provider default effort shows its recommended concrete level', () => {
  const record = makeRecord('/tmp/crate')
  const adapter = new AcpAgentAdapter(mockLaunch('v2-models', '/tmp/unused'), record, () => {})
  adapter.updateModelOptions([
    {
      id: 'model', category: 'model', currentValue: 'opus',
      options: [{ value: 'opus', name: 'Opus 5.5', _meta: {
        jetbrains: { air: { reasoningEfforts: { values: ['low', 'medium', 'high'], recommended: 'medium' } } },
      } }],
    },
    {
      id: 'effort', category: 'thought_level', currentValue: 'default',
      options: [{ value: 'default', name: 'Default' }, { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }],
    },
  ])
  assert.equal(record.session.effort.currentValue, 'medium')
  assert.deepEqual(record.session.effort.options.map((entry) => entry.name), ['Low', 'Medium', 'High'])
})

test('Claude default effort uses its supported medium recommendation when metadata is absent', () => {
  const record = makeRecord('/tmp/crate')
  record.session.provider = 'claude'
  const adapter = new AcpAgentAdapter(mockLaunch('v2-models', '/tmp/unused'), record, () => {})
  adapter.updateModelOptions([{
    id: 'effort', category: 'thought_level', currentValue: 'default',
    options: [{ value: 'default', name: 'Default' }, { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }],
  }])
  assert.equal(record.session.effort.currentValue, 'medium')
  assert.deepEqual(record.session.effort.options.map((entry) => entry.name), ['Low', 'Medium', 'High'])
})

test('xhigh reasoning is displayed as Extra High without changing its ACP value', () => {
  const record = makeRecord('/tmp/crate')
  const adapter = new AcpAgentAdapter(mockLaunch('v2-models', '/tmp/unused'), record, () => {})
  adapter.updateModelOptions([{
    id: 'effort', category: 'thought_level', currentValue: 'xhigh',
    options: [{ value: 'high', name: 'High' }, { value: 'xhigh', name: 'Xhigh' }],
  }])
  assert.equal(record.session.effort.currentValue, 'xhigh')
  assert.deepEqual(record.session.effort.options, [
    { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra High' },
  ])
})

test('model choices from legacy ACP models use session/set_model', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('v1-models', logPath), record, () => {})
    try {
      await adapter.loadModelOptions()
      assert.deepEqual(record.session.model, {
        configId: 'model', currentValue: 'sonnet',
        options: [{ value: 'sonnet', name: 'Sonnet' }, { value: 'opus', name: 'Opus' }],
        setModelMethod: 'session/set_model',
      })
      await adapter.setModel('opus')
      assert.equal(record.session.model.currentValue, 'opus')
      const request = received(logPath, 'session/set_model')[0]
      assert.equal(request.params.modelId, 'opus')
      assert.equal(received(logPath, 'session/set_config_option').length, 0)
    } finally {
      await shutdown(adapter, logPath)
    }
  })
})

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
    // Windows can retain a process working-directory handle briefly after
    // its PID is gone; let Node retry that transient teardown race.
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
    await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
}

function errorMessages(record) {
  return record.session.messages.filter((message) => message.role === 'error')
}

test('v2 peer: start, stream, complete, and close through a real subprocess', async () => {
  await withTempLog(async (logPath, cwd) => {
    let published = 0
    const turnSnapshots = []
    const record = makeRecord(cwd, { mcpServer: MCP_SERVER })
    const adapter = new AcpAgentAdapter(mockLaunch('v2', logPath), record, () => {
      published++
      turnSnapshots.push({
        status: record.session.status,
        assistantStreaming: record.session.messages.find((message) => message.role === 'assistant')?.streaming,
        hasTool: record.session.messages.some((message) => message.role === 'activity'),
      })
    })

    await adapter.send('hello')
    // v2 answers the prompt on insertion; completion arrives asynchronously
    // as the idle state update.
    await waitFor(() => record.session.status === 'ready', 'v2 turn completion')

    assert.equal(adapter.negotiatedVersion, 2)
    assert.equal(record.session.status, 'ready')
    const assistant = record.session.messages.find((message) => message.role === 'assistant')
    assert.equal(assistant.text, 'Hello, world')
    assert.equal(assistant.streaming, false)
    assert.ok(turnSnapshots.some((snapshot) => snapshot.status === 'running' &&
      snapshot.hasTool && snapshot.assistantStreaming === false),
    'the assistant progress ends when the tool call begins')
    assert.equal(
      record.session.messages.filter((message) => message.role === 'activity').length,
      1,
      'one tool call activity',
    )
    assert.equal(errorMessages(record).length, 0)
    assert.ok(published > 0)
    const activityCount = record.session.messages.filter((message) => message.role === 'activity').length
    adapter.rpc.emit('stderr', JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: record.providerSessionId, update: { sessionUpdate: 'agent_message_chunk' } },
    }))
    assert.equal(record.session.messages.filter((message) => message.role === 'activity').length, activityCount,
      'echoed ACP frames are not shown as agent activity')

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

test('launches requiring session MCP servers fail closed against a v2 HTTP-only peer (the RO-Crate proxy is stdio)', async () => {
  await withTempLog(async (logPath, cwd) => {
    // A v2 build that mounts HTTP MCP servers only: it advertises the mcp
    // capability, but RocKIT passes the RO-Crate proxy as a stdio server,
    // so the runtime discriminator must fail it exactly like the preflight
    // probe (both use the same shared capability predicate).
    const record = makeRecord(cwd, { mcpServer: MCP_SERVER })
    const adapter = new AcpAgentAdapter(
      mockLaunch('v2-http-mcp', logPath, { requireSessionMcpServers: true }),
      record,
      () => {},
    )

    await assert.rejects(adapter.send('hello'), (error) => {
      assert.match(error.message, /does not advertise MCP server support/)
      assert.match(error.message, /stdio server/, 'the error names the stdio requirement')
      return true
    })
    assert.equal(received(logPath, 'session/new').length, 0, 'no session was set up')
    assert.equal(received(logPath, 'session/prompt').length, 0, 'no prompt was ever sent')
    await shutdown(adapter, logPath)
  })
})

test('a stop followed by a late initialize rejection finishes the send as stopped', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('slow-init-reject', logPath), record, () => {})
    const sent = adapter.send('hello')
    // Stop while the slow initialize is still pending; its answer is an
    // internal error that arrives only after the stop.
    await waitFor(() => received(logPath, 'initialize').length === 1, 'initialize sent')
    const turnEnded = await adapter.cancel()
    assert.equal(turnEnded, true)
    await assert.rejects(sent, (error) => {
      assert.match(error.message, /was not sent/)
      assert.equal(error.userStopped, true, 'the stop owns the outcome, not the rejection')
      return true
    })
    assert.equal(received(logPath, 'session/prompt').length, 0, 'no prompt was dispatched')
    assert.equal(errorMessages(record).length, 0, 'no error was recorded for the stopped send')

    // The retry surfaces the real handshake failure itself.
    await assert.rejects(adapter.send('hello again'), /rejected the ACP v2 handshake: internal error/)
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
    // The fallback is visible: the user is told a new agent session is used.
    assert.ok(
      record.session.messages.some(
        (message) =>
          message.role === 'system' &&
          /could not be resumed.*new agent session/.test(message.text),
      ),
      'the transcript fallback is announced in the chat',
    )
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

test('an SDK-era saved chat without a provider session id announces the new-provider-session fallback', async () => {
  await withTempLog(async (logPath, cwd) => {
    const session = makeRecord(cwd).session
    session.messages.push(
      { id: 'm1', role: 'user', text: 'old question', createdAt: new Date().toISOString() },
      { id: 'm2', role: 'assistant', text: 'old answer', createdAt: new Date().toISOString() },
    )
    const record = { session }
    const adapter = new AcpAgentAdapter(mockLaunch('v2', logPath), record, () => {})
    await adapter.send('hello again')
    await waitFor(() => record.session.status === 'ready', 'turn completion')
    // The same notice the stale-id fallback shows: the chat continues in a
    // new agent session with the earlier transcript passed along.
    const notices = record.session.messages.filter(
      (message) => message.role === 'system' && /new agent session/.test(message.text),
    )
    assert.equal(notices.length, 1, 'the transcript fallback is announced exactly once')
    const prompt = received(logPath, 'session/prompt')[0]
    assert.match(prompt.params.prompt[0].text, /<restored_chat_transcript>/)
    assert.match(prompt.params.prompt[0].text, /Newest user message:\nhello again/)
    await shutdown(adapter, logPath)
  })
})

test('the transcript fallback notice is not duplicated when a stop during setup delays the retry', async () => {
  await withTempLog(async (logPath, cwd) => {
    const session = makeRecord(cwd).session
    session.messages.push(
      { id: 'm1', role: 'user', text: 'old question', createdAt: new Date().toISOString() },
      { id: 'm2', role: 'assistant', text: 'old answer', createdAt: new Date().toISOString() },
    )
    const record = { session }
    const adapter = new AcpAgentAdapter(mockLaunch('slow-init', logPath), record, () => {})
    const first = adapter.send('hello')
    await waitFor(() => received(logPath, 'initialize').length === 1, 'initialize sent')
    await adapter.cancel()
    await assert.rejects(first, /was not sent/)
    // The notice belongs to the fallback's use, not its arming: nothing is
    // announced while the prompt never reached the agent.
    assert.equal(
      record.session.messages.filter(
        (message) => message.role === 'system' && /new agent session/.test(message.text),
      ).length,
      0,
      'no notice before the fallback is used',
    )
    await adapter.send('hello')
    await waitFor(() => record.session.status === 'ready', 'retry turn completion')
    assert.equal(
      record.session.messages.filter(
        (message) => message.role === 'system' && /new agent session/.test(message.text),
      ).length,
      1,
      'the retry announces the fallback exactly once',
    )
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
    // The standard v2 prompt context reaches the card as safe text.
    assert.equal(permission.title, 'Read crate-metadata.json')
    assert.match(permission.description ?? '', /read the crate metadata file/)
    assert.match(permission.description ?? '', /Tool call: Read crate-metadata\.json/)
    adapter.respondToPermission(permission.requestId, 'once')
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
    adapter.respondToPermission(record.session.pendingPermission.requestId)
    await waitFor(() => record.session.status === 'ready', 'turn cancelled')
    assert.equal(errorMessages(record).length, 0)
    await shutdown(adapter, logPath)
  })
})

test('v1 permission requests surface the toolCall action context', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('v1-request-permission', logPath), record, () => {})
    const sent = adapter.send('hello')
    await waitFor(
      () => record.session.pendingPermission !== undefined,
      'v1 permission request surfaced',
    )
    const permission = record.session.pendingPermission
    assert.match(permission.title, /Reading crate|requests permission/)
    assert.match(permission.description ?? '', /Tool call: Reading crate/)
    adapter.respondToPermission(permission.requestId, 'once')
    await sent
    assert.equal(record.session.status, 'ready')
    const assistant = record.session.messages.find((message) => message.role === 'assistant')
    assert.equal(assistant.text, 'Hello')
    await shutdown(adapter, logPath)
  })
})

test('a permission request for another session is rejected, never surfaced', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('permission-wrong-session', logPath), record, () => {})
    await adapter.send('hello')
    // The turn ends cancelled after the client rejected the request.
    await waitFor(() => record.session.status === 'ready', 'turn ended after rejection')
    assert.equal(record.session.pendingPermission, undefined, 'no card was surfaced')
    assert.equal(
      record.session.messages.some((message) => message.role === 'activity' && /Permission requested/.test(message.text)),
      false,
      'no permission activity was recorded',
    )
    // The rejection itself is on the wire: an error response for the
    // permission request id.
    const responses = readLog(logPath)
      .map((entry) => entry.message)
      .filter((message) => message.id && String(message.id).startsWith('perm-'))
    assert.equal(responses.length, 1)
    assert.ok(responses[0].error, 'the mismatched request was rejected with an error')
    await shutdown(adapter, logPath)
  })
})

test('the agent withdrawing its permission request dismisses the card unanswered', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('permission-cancel-request', logPath), record, () => {})
    await adapter.send('hello')
    await waitFor(
      () => record.session.pendingPermission !== undefined,
      'permission request surfaced',
    )
    await waitFor(() => record.session.status === 'ready', 'turn ended after withdrawal')
    assert.equal(record.session.pendingPermission, undefined, 'the card was dismissed')
    // No answer was sent for the withdrawn request: the log holds no
    // client response for any of the agent's permission request ids.
    const answered = readLog(logPath)
      .map((entry) => entry.message)
      .filter(
        (message) =>
          String(message.id ?? '').startsWith('perm-') &&
          (message.result !== undefined || message.error !== undefined),
      )
    assert.equal(answered.length, 0, 'the withdrawn request was never answered')
    await shutdown(adapter, logPath)
  })
})

test('a stale permission click never answers the newer request', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('permission-overlap', logPath), record, () => {})
    await adapter.send('hello')
    // Request A appears, then the agent replaces it with request B that
    // offers the very same option ids.
    await waitFor(
      () => record.session.pendingPermission !== undefined,
      'first permission request surfaced',
    )
    const staleRequestId = record.session.pendingPermission.requestId
    await waitFor(
      () => record.session.pendingPermission !== undefined && record.session.pendingPermission.requestId !== staleRequestId,
      'replacement permission request surfaced',
    )
    const current = record.session.pendingPermission
    assert.deepEqual(
      current.options.map((option) => option.optionId),
      ['once', 'always', 'reject'],
      'the replacement offers the same option ids',
    )

    // A click rendered from the stale card (same option id) must be ignored.
    adapter.respondToPermission(staleRequestId, 'once')
    await sleep(150)
    assert.equal(record.session.status, 'running', 'the current request was not consumed')
    // No option was selected yet: the only logged permission response is
    // the client's decline of the stale request A when B replaced it.
    const staleAnswers = readLog(logPath)
      .map((entry) => entry.message)
      .filter((message) => message.result?.outcome?.outcome === 'selected')
    assert.equal(staleAnswers.length, 0, 'no option was selected for the current request yet')

    // Answering the current request by its own token completes the turn.
    adapter.respondToPermission(current.requestId, 'once')
    await waitFor(() => record.session.status === 'ready', 'turn completion after the real click')
    const finalAnswer = readLog(logPath)
      .map((entry) => entry.message)
      .find((message) => message.result?.outcome?.outcome === 'selected')
    assert.equal(finalAnswer.result.outcome.optionId, 'once')
    await shutdown(adapter, logPath)
  })
})

test('stopping the turn declines the pending permission request', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('request-permission', logPath), record, () => {})
    await adapter.send('hello')
    await waitFor(
      () => record.session.pendingPermission !== undefined,
      'permission request surfaced',
    )
    // The user stops the turn: the request cannot outlive it.
    const cancelWait = adapter.cancel()
    // The mock ends the turn once the decline arrives (the permission
    // response resolves the held turn).
    await cancelWait
    await waitFor(() => record.session.status === 'ready', 'turn stopped')
    assert.equal(record.session.pendingPermission, undefined, 'the card is gone')
    const decline = readLog(logPath)
      .map((entry) => entry.message)
      .find(
        (message) =>
          String(message.id ?? '').startsWith('perm-') && message.result !== undefined,
      )
    assert.ok(decline, 'the pending request was declined on the wire')
    assert.equal(decline.result.outcome.outcome, 'cancelled')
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

test('session setup failures keep the auth signal and sign-in instructions', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(
      mockLaunch('auth-error-session-new', logPath, {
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
    assert.equal(received(logPath, 'session/new').length, 1)
    await shutdown(adapter, logPath)
  })
})

test('stop while initialize is pending prevents the prompt dispatch and leaves retry usable (v2)', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('slow-init', logPath), record, () => {})
    const sent = adapter.send('hello')
    // Stop while the slow initialize is still pending.
    await waitFor(() => received(logPath, 'initialize').length === 1, 'initialize sent')
    const turnEnded = await adapter.cancel()
    assert.equal(turnEnded, true)
    await assert.rejects(sent, (error) => {
      assert.match(error.message, /was not sent/)
      assert.equal(error.userStopped, true)
      return true
    })
    // The original prompt never reached the agent.
    assert.equal(received(logPath, 'session/prompt').length, 0, 'no prompt was dispatched')

    // The connection finished negotiating and stays usable: retry works.
    await adapter.send('hello again')
    await waitFor(() => record.session.status === 'ready', 'retry turn completion')
    assert.equal(received(logPath, 'session/prompt').length, 1, 'exactly the retried prompt')
    await shutdown(adapter, logPath)
  })
})

test('stop while initialize is pending prevents the prompt dispatch (v1 peer)', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('slow-init-v1', logPath), record, () => {})
    const sent = adapter.send('hello')
    await waitFor(() => received(logPath, 'initialize').length >= 1, 'initialize sent')
    const turnEnded = await adapter.cancel()
    assert.equal(turnEnded, true)
    await assert.rejects(sent, /was not sent/)
    assert.equal(received(logPath, 'session/prompt').length, 0, 'no prompt was dispatched')
    assert.equal(adapter.negotiatedVersion, 1)
    // Retry on the negotiated v1 connection works.
    await adapter.send('hello again')
    assert.equal(received(logPath, 'session/prompt').length, 1)
    await shutdown(adapter, logPath)
  })
})

test('a send after a stop during setup waits for the in-flight setup instead of bypassing it', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('slow-init', logPath), record, () => {})
    const first = adapter.send('hello')
    await waitFor(() => received(logPath, 'initialize').length === 1, 'initialize sent')
    // Stop, then immediately send again — while the same setup is pending.
    await adapter.cancel()
    const second = adapter.send('hello again')
    await assert.rejects(first, /was not sent/)
    await second
    await waitFor(() => record.session.status === 'ready', 'second turn completion')
    // Only the second prompt was dispatched, exactly once, after setup.
    const prompts = received(logPath, 'session/prompt')
    assert.equal(prompts.length, 1)
    assert.match(
      prompts[0].params.prompt.map((block) => block.text ?? '').join(''),
      /hello again/,
    )
    assert.equal(record.session.status, 'ready')
    await shutdown(adapter, logPath)
  })
})

test('internal v2 initialize errors are reported, not retried over v1', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('reject-v2-internal', logPath), record, () => {})
    await assert.rejects(adapter.send('hello'), /rejected the ACP v2 handshake: internal error/)
    // No v1 connection was opened for a non-version failure.
    assert.equal(received(logPath, 'initialize').length, 1, 'no v1 retry happened')
    await shutdown(adapter, logPath)
  })
})

test('an initialize error about credentials keeps the sign-in hint and is not retried over v1', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(
      mockLaunch('auth-error-init', logPath, {
        loginInstructions: 'Sign in to Claude with `claude login` in a terminal.',
      }),
      record,
      () => {},
    )
    await assert.rejects(adapter.send('hello'), (error) => {
      assert.match(error.message, /rejected the ACP v2 handshake: Authentication required/)
      assert.match(error.message, /claude login/, 'the provider sign-in hint is appended')
      return true
    })
    // The strict version negotiation is untouched: a credentials failure
    // is not a version rejection, so no fresh v1 connection was opened.
    assert.equal(received(logPath, 'initialize').length, 1)
    assert.equal(received(logPath, 'session/new').length, 0, 'no session was set up')
    await shutdown(adapter, logPath)
  })
})

test('a v1 initialize leg that needs sign-in keeps the hint in the combined failure', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(
      mockLaunch('auth-error-init-v1', logPath, {
        loginInstructions: 'Sign in to Claude with `claude login` in a terminal.',
      }),
      record,
      () => {},
    )
    await assert.rejects(adapter.send('hello'), (error) => {
      assert.match(error.message, /could not negotiate ACP v1 or v2/)
      assert.match(error.message, /Authentication required/)
      assert.match(error.message, /claude login/, 'the provider sign-in hint is appended')
      return true
    })
    // The genuine version rejection justified exactly one v1 retry; the
    // v1 leg then failed on credentials, not on negotiation.
    assert.equal(received(logPath, 'initialize').length, 2)
    await shutdown(adapter, logPath)
  })
})

test('v2 mode option with category, arbitrary configId, and grouped values is switched to manual', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('v2-category-mode', logPath), record, () => {})
    await adapter.send('hello')
    await waitFor(() => record.session.status === 'ready', 'turn completion after mode switch')
    const switchRequest = received(logPath, 'session/set_config_option')[0]
    assert.deepEqual(switchRequest.params, {
      sessionId: record.providerSessionId,
      configId: 'approval-policy',
      value: 'default',
      type: 'id',
    })
    const activity = record.session.messages.find(
      (message) => message.role === 'activity' && /approval mode set to default/.test(message.text),
    )
    assert.ok(activity, 'the manual switch was reported in the chat')
    await shutdown(adapter, logPath)
  })
})

test('in-chat sign-in uses the advertised browser-driven method (v2 auth/login)', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('auth-methods', logPath), record, () => {})
    await adapter.authenticate()
    const login = received(logPath, 'auth/login')
    assert.equal(login.length, 1)
    // The API-key method (a credential routed through the client) is never
    // chosen; the browser-driven ChatGPT method is.
    assert.equal(login[0].params.methodId, 'chat-gpt')
    assert.equal(
      record.session.messages.some(
        (message) => message.role === 'system' && /Signed in to mock ACP agent/.test(message.text),
      ),
      true,
    )
    await shutdown(adapter, logPath)
  })
})

test('in-chat sign-in uses the v1 authenticate request', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('v1-auth-methods', logPath), record, () => {})
    await adapter.authenticate()
    assert.equal(adapter.negotiatedVersion, 1)
    const login = received(logPath, 'authenticate')
    assert.equal(login.length, 1)
    assert.equal(login[0].params.methodId, 'chat-gpt')
    await shutdown(adapter, logPath)
  })
})

test('peers without sign-in methods fail with the provider instructions', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(
      mockLaunch('v2', logPath, {
        loginInstructions: 'Sign in with `opencode auth login`.',
      }),
      record,
      () => {},
    )
    await assert.rejects(adapter.authenticate(), (error) => {
      assert.match(error.message, /no in-chat sign-in method/)
      assert.match(error.message, /opencode auth login/)
      return true
    })
    await shutdown(adapter, logPath)
  })
})

test('permission cards answer by a RocKIT token, never the wire request id', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('request-permission', logPath), record, () => {})
    try {
      await adapter.send('hello')
      await waitFor(
        () => record.session.pendingPermission?.options?.length === 3,
        'permission request surfaced',
      )
      const permission = record.session.pendingPermission
      assert.match(permission.requestId, /^perm-/, 'the card id is a RocKIT token')
      // Answering by the token still answers the agent's own wire id: the
      // mock logs the response it received, carrying that wire id.
      adapter.respondToPermission(permission.requestId, 'once')
      await waitFor(() => record.session.status === 'ready', 'turn completion after approval')
      const answer = readLog(logPath)
        .map((entry) => entry.message)
        .find(
          (message) =>
            String(message.id ?? '').startsWith('perm-') && message.result !== undefined,
        )
      assert.ok(answer, 'the answer reached the agent')
      assert.notEqual(
        permission.requestId,
        String(answer.id),
        'the card id is not the connection-local wire id',
      )
      assert.equal(answer.result.outcome.optionId, 'once')
      await shutdown(adapter, logPath)
    } finally {
      adapter.dispose()
    }
  })
})

test('a stale token never answers the re-asked request after a reconnect, even under the same wire id', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('permission-reconnect', logPath), record, () => {})
    try {
      // Turn 1: the request surfaces, then the connection dies with the
      // request still pending (the mock exits while it is unanswered).
      await adapter.send('hello die-please')
      await waitFor(
        () => record.session.pendingPermission !== undefined,
        'first permission request surfaced',
      )
      const staleToken = record.session.pendingPermission.requestId
      const firstMockPid = readLog(logPath).find((entry) => !entry.daemon).pid
      await waitFor(
        () => record.session.status === 'error' && record.session.pendingPermission === undefined,
        'connection death declined the pending request',
      )

      // Turn 2 on a fresh connection: the agent re-asks under the very same
      // fixed wire id. Only the fresh RocKIT token tells them apart.
      await adapter.send('hello again')
      await waitFor(
        () => record.session.pendingPermission !== undefined,
        're-asked permission request surfaced',
      )
      const current = record.session.pendingPermission
      const secondMockPid = readLog(logPath)
        .filter((entry) => !entry.daemon)
        .map((entry) => entry.pid)
        .find((pid) => pid !== firstMockPid)
      assert.ok(secondMockPid, 'the retry ran on a fresh connection')
      assert.notEqual(current.requestId, staleToken, 'the re-asked request got a fresh token')

      // A click rendered from the first card (its token; the wire id and
      // option ids are identical) must not consume the current request:
      // the card stays pending and no option is selected.
      adapter.respondToPermission(staleToken, 'once')
      await sleep(150)
      assert.equal(
        record.session.pendingPermission?.requestId,
        current.requestId,
        'the current request was not consumed by the stale token',
      )
      assert.equal(
        readLog(logPath).some(
          (entry) => entry.message?.result?.outcome?.outcome === 'selected',
        ),
        false,
        'no option was selected by the stale click',
      )
      // Answering by the current token completes the turn, and the answer
      // carries the fixed wire id both requests shared.
      adapter.respondToPermission(current.requestId, 'once')
      await waitFor(() => record.session.status === 'ready', 'turn completion after the real click')
      const answer = readLog(logPath)
        .map((entry) => entry.message)
        .find((message) => message.result?.outcome?.outcome === 'selected')
      assert.ok(answer, 'the real click answered on the wire')
      assert.equal(String(answer.id), 'perm-reconnect-fixed', 'both requests shared the wire id')
      assert.equal(answer.result.outcome.optionId, 'once')
    } finally {
      adapter.dispose()
    }
  })
})

test('a programmatic send waits for a pending sign-in over a slow negotiation', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('auth-methods-slow', logPath), record, () => {})
    try {
      // The sign-in starts and hangs inside the delayed negotiation, then in
      // the delayed auth/login answer.
      const auth = adapter.authenticate()
      await sleep(100)
      // A programmatic send while the sign-in is pending: neither session
      // setup nor the prompt may run in parallel with the authorization.
      const sent = adapter.send('hello')
      await auth
      await sent
      await waitFor(() => record.session.status === 'ready', 'turn completion')
      const log = readLog(logPath)
        .map((entry) => entry.message)
        .filter((message) => message.method)
      const orderOf = (method) => log.findIndex((message) => message.method === method)
      assert.equal(
        log.filter((message) => message.method === 'initialize').length,
        1,
        'one negotiation shared by the sign-in and the send',
      )
      assert.ok(orderOf('auth/login') >= 0, 'the sign-in ran')
      assert.ok(
        orderOf('session/new') > orderOf('auth/login'),
        'session setup waited for the sign-in to finish',
      )
      assert.ok(
        orderOf('session/prompt') > orderOf('auth/login'),
        'the prompt was dispatched only after the sign-in',
      )
    } finally {
      adapter.dispose()
    }
  })
})

test('a v1 initialize leg whose structured errorName says auth keeps the hint without text guessing', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(
      mockLaunch('auth-error-init-v1-structured', logPath, {
        loginInstructions: 'Sign in to Claude with `claude login` in a terminal.',
      }),
      record,
      () => {},
    )
    await assert.rejects(adapter.send('hello'), (error) => {
      assert.match(error.message, /could not negotiate ACP v1 or v2/)
      // The v1 leg's message text carries no credential wording at all;
      // the hint can only have come from the structured data.errorName.
      assert.doesNotMatch(error.message.split('\n\n')[0], /auth|login|credential|sign in|unauthorized|forbidden/i)
      assert.match(error.message, /claude login/, 'the structured signal kept the sign-in hint')
      return true
    })
    assert.equal(received(logPath, 'initialize').length, 2)
    await shutdown(adapter, logPath)
  })
})

test('dispatch admission runs exactly at the wire write, never for pre-dispatch failures', async () => {
  await withTempLog(async (logPath, cwd) => {
    // A session setup failure: the prompt never left the client, so the
    // admission must not run.
    const failed = makeRecord(cwd)
    const failedAdapter = new AcpAgentAdapter(
      mockLaunch('fail-session-new', logPath),
      failed,
      () => {},
    )
    let admitted = 0
    await assert.rejects(
      failedAdapter.send('hello', () => {
        admitted += 1
      }),
      /session setup failed/,
    )
    assert.equal(admitted, 0, 'a rejected startup never admits the prompt')
    await shutdown(failedAdapter, logPath)

    // A stop while initialize is pending: same rule.
    fs.rmSync(logPath, { force: true })
    const stopped = makeRecord(cwd)
    const stoppedAdapter = new AcpAgentAdapter(mockLaunch('slow-init', logPath), stopped, () => {})
    const sent = stoppedAdapter.send('hello', () => {
      admitted += 1
    })
    await waitFor(() => received(logPath, 'initialize').length === 1, 'initialize sent')
    await stoppedAdapter.cancel()
    await assert.rejects(sent, /was not sent/)
    assert.equal(admitted, 0, 'a stopped setup never admits the prompt')
    await shutdown(stoppedAdapter, logPath)

    // A dispatched turn: the admission runs exactly once, synchronously at
    // the point of no return — before the send settles, with the turn
    // already active on the adapter.
    fs.rmSync(logPath, { force: true })
    const done = makeRecord(cwd)
    const doneAdapter = new AcpAgentAdapter(mockLaunch('v2', logPath), done, () => {})
    let admittedDispatches = 0
    let admissionBeforeSettle = false
    let turnActiveAtAdmission = false
    let settled = false
    await doneAdapter
      .send('hello', () => {
        admittedDispatches += 1
        admissionBeforeSettle = !settled
        turnActiveAtAdmission = doneAdapter.isBusy()
      })
      .then(() => {
        settled = true
      })
    assert.equal(admittedDispatches, 1, 'exactly one admission per dispatched turn')
    assert.equal(admissionBeforeSettle, true, 'the admission runs before the send settles')
    assert.equal(
      turnActiveAtAdmission,
      true,
      'the admission runs with the turn already on the wire',
    )
    await shutdown(doneAdapter, logPath)
  })
})

test('authenticate is refused while a send is settling or a turn is running', async () => {
  await withTempLog(async (logPath, cwd) => {
    // While the send is still settling (slow initialize owns the chain):
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('slow-init', logPath), record, () => {})
    try {
      const sent = adapter.send('hello')
      await waitFor(() => received(logPath, 'initialize').length === 1, 'initialize sent')
      await assert.rejects(adapter.authenticate(), /still working on the previous message/)
      await adapter.cancel()
      await assert.rejects(sent, /was not sent/)
    } finally {
      await shutdown(adapter, logPath)
    }

    // While a turn is running on the wire:
    fs.rmSync(logPath, { force: true })
    const running = makeRecord(cwd)
    const runningAdapter = new AcpAgentAdapter(
      mockLaunch('auth-methods', logPath),
      running,
      () => {},
    )
    try {
      const sent = runningAdapter.send('hold please')
      await waitFor(() => received(logPath, 'session/prompt').length === 1, 'prompt dispatched')
      await assert.rejects(runningAdapter.authenticate(), /still working on the previous message/)
      await runningAdapter.cancel()
      await sent
    } finally {
      await shutdown(runningAdapter, logPath)
    }
  })
})
