const assert = require('node:assert/strict')
const test = require('node:test')
const { CodexAcpAdapter, codexAcpLaunchConfig } = require('../lib/node/native-agent-service-impl')

function makeAdapter() {
  const session = {
    id: 'rockit-session',
    provider: 'codex',
    cwd: '/tmp/rockit-test',
    status: 'running',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    messages: [],
  }
  const record = { session, providerSessionId: 'acp-session' }
  let published = 0
  const adapter = new CodexAcpAdapter(
    record,
    () => published++,
    codexAcpLaunchConfig('/test/codex'),
  )
  const update = (body) =>
    adapter.handleMessage({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'acp-session', update: body },
    })
  return { adapter, record, update, published: () => published }
}

test('ACP v2 message upserts and idle state update complete a Codex turn', () => {
  const { adapter, record, update, published } = makeAdapter()
  update({ sessionUpdate: 'state_update', state: 'idle' })
  assert.equal(
    record.session.status,
    'running',
    'initial idle snapshot is not turn completion',
  )

  adapter.turnActive = true
  update({
    sessionUpdate: 'agent_message_chunk',
    messageId: 'm1',
    content: { type: 'text', text: 'Hel' },
  })
  update({
    sessionUpdate: 'agent_message_chunk',
    messageId: 'm1',
    content: { type: 'text', text: 'lo' },
  })
  assert.equal(record.session.messages[0].text, 'Hello')
  update({
    sessionUpdate: 'agent_message',
    messageId: 'm1',
    content: [{ type: 'text', text: 'Hello, world' }],
  })
  assert.equal(
    record.session.messages[0].text,
    'Hello, world',
    'whole message replaces streamed content',
  )

  update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 't1',
    title: 'Reading crate',
    status: 'in_progress',
  })
  update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' })
  assert.equal(
    record.session.messages.filter((message) => message.role === 'activity').length,
    1,
  )
  assert.equal(record.session.messages[1].text, 'Tool: Reading crate')

  update({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' })
  assert.equal(record.session.status, 'ready')
  assert.equal(record.session.messages[0].streaming, false)
  assert.ok(published() >= 5)
})

test('ACP cancellation waits for the idle acknowledgement', async () => {
  const { adapter, record, update } = makeAdapter()
  const notifications = []
  adapter.rpc = { notify: (...args) => notifications.push(args), dispose() {} }
  adapter.turnActive = true
  let finished = false
  const cancellation = adapter.cancel().then(() => {
    finished = true
  })
  await Promise.resolve()
  assert.equal(finished, false)
  assert.deepEqual(notifications, [['session/cancel', { sessionId: 'acp-session' }]])
  update({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'cancelled' })
  await cancellation
  assert.equal(finished, true)
  assert.equal(record.session.status, 'ready')
  adapter.dispose()
})

test('permission requests are surfaced, never silently approved', () => {
  const { adapter, record } = makeAdapter()
  const responses = []
  const errors = []
  adapter.rpc = {
    respond: (...args) => responses.push(args),
    respondError: (...args) => errors.push(args),
  }
  adapter.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'session/request_permission',
    params: {
      sessionId: 'acp-session',
      title: 'Run a shell command',
      options: [
        { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
      ],
    },
  })
  assert.deepEqual(responses, [], 'no automatic answer was sent')
  assert.deepEqual(errors, [], 'a well-formed request is not rejected')
  // The card is identified by a RocKIT-generated token, never the wire id.
  const firstToken = record.session.pendingPermission.requestId
  assert.match(firstToken, /^perm-/, 'the card id is a RocKIT token')
  assert.notEqual(firstToken, '4', 'the card id is not the wire id')
  assert.deepEqual(
    record.session.pendingPermission.options.map((option) => option.optionId),
    ['once', 'reject'],
  )
  assert.equal(
    record.session.messages.some((message) => message.role === 'activity' && message.text === 'Permission requested'),
    true,
    'the request is visible in the activity trail',
  )

  // Answering by the token answers the agent's own wire id on the wire.
  adapter.respondToPermission(firstToken, 'once')
  assert.deepEqual(responses, [[4, { outcome: { outcome: 'selected', optionId: 'once' } }]])
  assert.equal(record.session.pendingPermission, undefined)

  adapter.handleMessage({
    jsonrpc: '2.0',
    id: 5,
    method: 'session/request_permission',
    params: {
      sessionId: 'acp-session',
      options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' }],
    },
  })
  const secondToken = record.session.pendingPermission.requestId
  assert.notEqual(secondToken, firstToken, 'every request gets a fresh token')
  adapter.respondToPermission(secondToken)
  assert.deepEqual(responses[1], [5, { outcome: { outcome: 'cancelled' } }], 'omitted option declines')

  // A click carrying a stale token never answers the current request.
  adapter.handleMessage({
    jsonrpc: '2.0',
    id: 6,
    method: 'session/request_permission',
    params: {
      sessionId: 'acp-session',
      options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' }],
    },
  })
  adapter.respondToPermission(secondToken, 'once')
  assert.equal(responses.length, 2, 'the stale click was ignored')
  assert.match(record.session.pendingPermission.requestId, /^perm-/)
  adapter.respondToPermission(record.session.pendingPermission.requestId)
})

test('a permission request naming another session is rejected outright', () => {
  const { adapter, record } = makeAdapter()
  const responses = []
  const errors = []
  adapter.rpc = {
    respond: (...args) => responses.push(args),
    respondError: (...args) => errors.push(args),
  }
  adapter.handleMessage({
    jsonrpc: '2.0',
    id: 9,
    method: 'session/request_permission',
    params: {
      sessionId: 'some-other-session',
      options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' }],
    },
  })
  assert.deepEqual(responses, [], 'nothing was answered')
  assert.equal(errors.length, 1, 'the mismatched request was rejected')
  assert.equal(errors[0][0], 9)
  assert.equal(record.session.pendingPermission, undefined, 'no card was surfaced')
})

test('closing the chat declines a pending permission request', () => {
  const { adapter, record } = makeAdapter()
  const responses = []
  adapter.rpc = { respond: (...args) => responses.push(args), dispose() {} }
  adapter.handleMessage({
    jsonrpc: '2.0',
    id: 7,
    method: 'session/request_permission',
    params: {
      sessionId: 'acp-session',
      options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' }],
    },
  })
  adapter.dispose()
  assert.deepEqual(responses, [[7, { outcome: { outcome: 'cancelled' } }]])
  assert.equal(record.session.pendingPermission, undefined)
})

test('a duplicate permission request declines the stale one', () => {
  const { adapter } = makeAdapter()
  const responses = []
  adapter.rpc = { respond: (...args) => responses.push(args) }
  for (const id of [4, 5]) {
    adapter.handleMessage({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: {
        sessionId: 'acp-session',
        options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' }],
      },
    })
  }
  assert.deepEqual(
    responses,
    [[4, { outcome: { outcome: 'cancelled' } }]],
    'the first request was declined when the second arrived',
  )
  assert.match(
    adapter.record.session.pendingPermission.requestId,
    /^perm-/,
    'the surviving request keeps a fresh RocKIT token',
  )
})

test('the bundled Codex launch opts into best-effort manual approval explicitly', () => {
  // The bundled adapter is RocKIT's own launch and intentionally starts in
  // the agent-full-access mode, so its permission-mode handling stays
  // best-effort: a mode switch is attempted when offered but never fails
  // the session. This must be an explicit policy, not the accident of the
  // shared client's auto-approving-mode detection not matching
  // "agent-full-access" — externally detected providers keep the
  // fail-closed default.
  const launch = codexAcpLaunchConfig('/test/codex')
  assert.equal(launch.manualApprovalPolicy, 'best-effort')
  assert.equal(launch.env.INITIAL_AGENT_MODE, 'agent-full-access')
  assert.equal(launch.env.CODEX_PATH, '/test/codex')
})

test('a best-effort launch records an unswitchable auto mode instead of failing', () => {
  const { adapter, record } = makeAdapter()
  // Simulate the shared client's mode check on a session whose switch was
  // refused: the bundled policy keeps the session alive and the refusal
  // visible as an activity entry.
  adapter.wireVersion = 2
  adapter.record.providerSessionId = 'acp-session'
  adapter.handleUnmanualApprovalMode('switching to the manual permission choice "default" failed')
  const activity = record.session.messages.find(
    (message) => message.role === 'activity' && /kept an auto-approving permission mode/.test(message.text),
  )
  assert.ok(activity, 'the unswitchable mode is recorded, not thrown')
  assert.match(activity.details[0].text, /manual permission choice/)
  assert.match(activity.details[0].text, /failed/)
})
