const assert = require('node:assert/strict')
const test = require('node:test')
const { CodexAcpAdapter } = require('../lib/node/native-agent-service-impl')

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
  const adapter = new CodexAcpAdapter(record, () => published++)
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
  adapter.rpc = { respond: (...args) => responses.push(args) }
  adapter.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'session/request_permission',
    params: {
      options: [
        { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
      ],
    },
  })
  assert.deepEqual(responses, [], 'no automatic answer was sent')
  assert.equal(record.session.pendingPermission.requestId, '4')
  assert.deepEqual(
    record.session.pendingPermission.options.map((option) => option.optionId),
    ['once', 'reject'],
  )
  assert.equal(
    record.session.messages.some((message) => message.role === 'activity' && message.text === 'Permission requested'),
    true,
    'the request is visible in the activity trail',
  )

  adapter.respondToPermission('once')
  assert.deepEqual(responses, [[4, { outcome: { outcome: 'selected', optionId: 'once' } }]])
  assert.equal(record.session.pendingPermission, undefined)

  adapter.handleMessage({
    jsonrpc: '2.0',
    id: 5,
    method: 'session/request_permission',
    params: { options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' }] },
  })
  adapter.respondToPermission()
  assert.deepEqual(responses[1], [5, { outcome: { outcome: 'cancelled' } }], 'omitted option declines')
})

test('closing the chat declines a pending permission request', () => {
  const { adapter, record } = makeAdapter()
  const responses = []
  adapter.rpc = { respond: (...args) => responses.push(args), dispose() {} }
  adapter.handleMessage({
    jsonrpc: '2.0',
    id: 7,
    method: 'session/request_permission',
    params: { options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' }] },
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
      params: { options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' }] },
    })
  }
  assert.deepEqual(
    responses,
    [[4, { outcome: { outcome: 'cancelled' } }]],
    'the first request was declined when the second arrived',
  )
  assert.equal(adapter.record.session.pendingPermission.requestId, '5')
})
