const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { NativeAgentServiceImpl } = require('../lib/node/native-agent-service-impl')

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
