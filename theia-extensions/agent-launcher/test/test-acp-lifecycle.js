const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { spawn } = require('node:child_process')
const { AcpAgentAdapter } = require('../lib/node/acp-agent-adapter')
const {
  JsonRpcChildProcess,
  resolveJsonRpcLaunch,
  killAllJsonRpcProcessesForExit,
  collectDescendantPids,
  hasVerifiableProcessIdentity,
  killOwnedProcessGroupSync,
  readProcessStartTime,
  isSameOwnedProcess,
  retainedOwnedProcessCount,
} = require('../lib/node/json-rpc-child-process')
const { ROCKIT_AGENT_CONTEXT_PROMPT } = require('../lib/node/native-agent-chat-model')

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

/**
 * True when the pid is alive and still names the fixture process carrying
 * the marker. The cmdline check guards against PID reuse: a live pid whose
 * command line lost the marker is a different process and counts as gone,
 * so tests never assert against (or act on) processes they do not own.
 */
function isOwnedMarkerAlive(pid, marker) {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  try {
    const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    return cmdline.includes(marker)
  } catch {
    return false
  }
}

async function shutdown(adapter, logPath) {
  adapter.dispose()
  const pids = [...new Set(readLog(logPath).map((entry) => entry.pid))]
  await waitFor(() => pids.every(isDead), 'mock agent processes to exit')
}

async function withTempLog(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-acp-test-'))
  const logPath = path.join(dir, 'mock-agent-log.jsonl')
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit acp fixture '))
  try {
    return await run(logPath, cwd)
  } finally {
    // Child shutdown can release Windows directory handles after the exit
    // event; retry only the disposable fixture directories.
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
    await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
}

const savedTimeouts = {}

test.before(() => {
  savedTimeouts.initialize = AcpAgentAdapter.initializeTimeoutMs
  savedTimeouts.cancel = AcpAgentAdapter.cancelAckTimeoutMs
})

test.after(() => {
  AcpAgentAdapter.initializeTimeoutMs = savedTimeouts.initialize
  AcpAgentAdapter.cancelAckTimeoutMs = savedTimeouts.cancel
})

test('peer without systemPrompt: RocKIT context rides with the first prompt only', async () => {
  await withTempLog(async (logPath, cwd) => {
    for (const mode of ['v2-no-sysprompt', 'v1-no-sysprompt']) {
      fs.rmSync(logPath, { force: true })
      const record = makeRecord(cwd)
      const adapter = new AcpAgentAdapter(mockLaunch(mode, logPath), record, () => {})
      await adapter.send('first question')
      // One prompt per turn, like the chat service enforces: the next
      // prompt waits for the first turn to complete.
      await waitFor(() => record.session.status === 'ready', `${mode} first turn completion`)
      await adapter.send('second question')
      await waitFor(() => record.session.status === 'ready', `${mode} second turn completion`)
      await shutdown(adapter, logPath)

      const sessionNew = received(logPath, 'session/new')[0]
      assert.equal(sessionNew.params.systemPrompt, undefined, `${mode}: no systemPrompt in setup`)
      const prompts = received(logPath, 'session/prompt')
      assert.equal(prompts.length, 2, `${mode}: two prompts`)
      const first = prompts[0].params.prompt
      assert.equal(first.length, 2, `${mode}: context block plus user text`)
      assert.deepEqual(
        first[0],
        { type: 'text', text: ROCKIT_AGENT_CONTEXT_PROMPT, annotations: { audience: ['assistant'] } },
        `${mode}: assistant-audience context block`,
      )
      assert.deepEqual(first[1], { type: 'text', text: 'first question' }, `${mode}: user text untouched`)
      assert.deepEqual(
        prompts[1].params.prompt,
        [{ type: 'text', text: 'second question' }],
        `${mode}: context is sent only once`,
      )
    }
  })
})

test('peer with systemPrompt keeps using session setup, not prompt blocks', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('v2', logPath), record, () => {})
    await adapter.send('hello')
    await waitFor(() => record.session.status === 'ready', 'turn completion')
    await shutdown(adapter, logPath)
    const prompts = received(logPath, 'session/prompt')
    assert.deepEqual(prompts[0].params.prompt, [{ type: 'text', text: 'hello' }])
    assert.equal(received(logPath, 'session/new')[0].params.systemPrompt.mode, 'append')
  })
})

test('silent peer: initialize is bounded and does not retry v1', async () => {
  await withTempLog(async (logPath, cwd) => {
    // The bound must comfortably exceed a peer's process boot. The timer
    // starts when `initialize` is written (right after spawn), and the
    // timeout's disposal hard-kills the tree immediately on Windows
    // (taskkill, no grace period): a peer that has not booted within the
    // bound never logs the initialize it received, so the launch counts
    // below would see an empty log — a false "no launch" instead of the
    // single launch this test asserts.
    const initializeBoundMs = 2000
    AcpAgentAdapter.initializeTimeoutMs = initializeBoundMs
    try {
      const record = makeRecord(cwd)
      const adapter = new AcpAgentAdapter(mockLaunch('hang-init', logPath), record, () => {})
      await assert.rejects(
        adapter.send('hello'),
        new RegExp(`did not answer initialize within ${initializeBoundMs}ms`),
      )
      // The rejection races the peer's first log append by mere
      // milliseconds on Windows (the kill lands after the rejection
      // surfaces); the counts are only meaningful once the peer recorded
      // the initialize it received.
      await waitFor(
        () => received(logPath, 'initialize').length >= 1,
        'the silent peer to record its initialize',
      )
      const pids = [...new Set(readLog(logPath).map((entry) => entry.pid))]
      assert.equal(pids.length, 1, 'a silent peer is not relaunched for a v1 attempt')
      assert.equal(received(logPath, 'initialize').length, 1)
      await waitFor(() => isDead(pids[0]), 'hung peer release')
    } finally {
      AcpAgentAdapter.initializeTimeoutMs = savedTimeouts.initialize
    }
  })
})

test('unacknowledged cancellation reports the turn as still running', async () => {
  await withTempLog(async (logPath, cwd) => {
    AcpAgentAdapter.cancelAckTimeoutMs = 200
    try {
      const record = makeRecord(cwd)
      const adapter = new AcpAgentAdapter(mockLaunch('ignore-cancel', logPath), record, () => {})
      // v2 answers the prompt request on insertion; the turn keeps running.
      await adapter.send('hold please')
      assert.equal(record.session.status, 'running')
      const ended = await adapter.cancel()
      assert.equal(ended, false, 'peer never acknowledged the cancel')
      assert.equal(record.session.status, 'running', 'no premature ready status')
      await shutdown(adapter, logPath)
    } finally {
      AcpAgentAdapter.cancelAckTimeoutMs = savedTimeouts.cancel
    }
  })
})

test('acknowledged cancellation reports the turn as ended', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('v2', logPath), record, () => {})
    const sent = adapter.send('hold please')
    await waitFor(() => received(logPath, 'session/prompt').length === 1, 'prompt request')
    const ended = await adapter.cancel()
    assert.equal(ended, true)
    await sent
    await shutdown(adapter, logPath)
  })
})

test('process cwd stays distinct from the crate session cwd', async () => {
  await withTempLog(async (logPath, cwd) => {
    const processCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit harness checkout '))
    try {
      const record = makeRecord(cwd)
      const adapter = new AcpAgentAdapter(
        mockLaunch('v2', logPath, { processCwd }),
        record,
        () => {},
      )
      await adapter.send('hello')
      await waitFor(() => record.session.status === 'ready', 'turn completion')
      await shutdown(adapter, logPath)
      const sessionNew = received(logPath, 'session/new')[0]
      assert.equal(sessionNew.params.cwd, cwd, 'session setup carries the crate cwd')
      const expectedProcessCwd = fs.realpathSync(processCwd)
      for (const entry of readLog(logPath)) {
        assert.equal(entry.cwd, expectedProcessCwd, 'the agent process ran in its own working directory')
      }
    } finally {
      fs.rmSync(processCwd, { recursive: true, force: true })
    }
  })
})

test('disposeForShutdown kills the owned process synchronously', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('v2', logPath), record, () => {})
    await adapter.send('hello')
    await waitFor(() => record.session.status === 'ready', 'turn completion')
    const pid = readLog(logPath)[0].pid
    assert.equal(isDead(pid), false)
    adapter.disposeForShutdown()
    // SIGKILL was delivered synchronously; allow the kernel a moment.
    await waitFor(() => isDead(pid), 'process death after synchronous shutdown kill')
  })
})

test('the process-exit hook kills every live transport', async () => {
  await withTempLog(async (logPath, cwd) => {
    const first = new JsonRpcChildProcess(
      process.execPath,
      [MOCK_AGENT, 'v2', logPath],
      cwd,
      process.env,
    )
    const second = new JsonRpcChildProcess(
      process.execPath,
      [MOCK_AGENT, 'v2', logPath],
      cwd,
      process.env,
    )
    try {
      // Exchange one message per transport so each mock logs its pid.
      await Promise.all([
        first.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'rockit' } }),
        second.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'rockit' } }),
      ])
      const pids = [...new Set(readLog(logPath).map((entry) => entry.pid))]
      assert.equal(pids.length, 2)
      killAllJsonRpcProcessesForExit()
      await waitFor(() => pids.every(isDead), 'all transports killed by the exit hook')
    } finally {
      first.dispose()
      second.dispose()
    }
  })
})

test('an auto-approving permission mode is switched to the manual choice after setup', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('v2-auto-mode', logPath), record, () => {})
    await adapter.send('hello')
    await waitFor(() => record.session.status === 'ready', 'turn completion')
    await shutdown(adapter, logPath)

    const switchRequest = readLog(logPath)
      .map((entry) => entry.message)
      .find((message) => message.method === 'session/set_config_option')
    assert.ok(switchRequest, 'the client switched the auto mode away')
    assert.equal(switchRequest.params.configId, 'mode')
    assert.equal(switchRequest.params.value, 'default')
    assert.equal(switchRequest.params.type, 'id', 'v2 select values carry the type discriminator')
    const activity = record.session.messages
      .filter((message) => message.role === 'activity')
      .map((message) => message.text)
      .join('\n')
    assert.match(activity, /approval mode set to default/)
  })
})

test('a session already in the manual permission mode is left alone', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('v2-manual-mode', logPath), record, () => {})
    await adapter.send('hello')
    await waitFor(() => record.session.status === 'ready', 'turn completion')
    await shutdown(adapter, logPath)
    assert.equal(
      received(logPath, 'session/set_config_option').length,
      0,
      'no mode switch for a manual session',
    )
  })
})

test('a v1 session starting in yolo mode is switched via session/set_mode', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('v1-yolo-mode', logPath), record, () => {})
    await adapter.send('hello')
    await waitFor(() => record.session.status === 'ready', 'turn completion')
    await shutdown(adapter, logPath)
    const switchRequest = received(logPath, 'session/set_mode')[0]
    assert.ok(switchRequest, 'the client switched the yolo mode away')
    assert.equal(switchRequest.params.modeId, 'default')
  })
})

test('an auto mode whose switch is rejected fails setup and never prompts', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('v2-auto-mode-reject', logPath), record, () => {})
    await assert.rejects(
      adapter.send('hello'),
      (error) => {
        assert.match(error.message, /cannot run with manual approvals/)
        assert.match(error.message, /auto-approving permission mode "auto"/)
        assert.match(error.message, /manual permission choice "default"/)
        assert.match(error.message, /mode switch rejected by policy/)
        assert.match(error.message, /start a new chat/)
        return true
      },
    )
    assert.equal(
      received(logPath, 'session/prompt').length,
      0,
      'no prompt is sent to an auto-approving session',
    )
    // The failed setup releases the connection, so the agent process is gone.
    const pids = [...new Set(readLog(logPath).map((entry) => entry.pid))]
    await waitFor(() => pids.every(isDead), 'failed-setup connection release')
  })
})

test('an auto mode offering no manual choice fails setup and never prompts', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(
      mockLaunch('v2-auto-mode-no-choice', logPath),
      record,
      () => {},
    )
    await assert.rejects(
      adapter.send('hello'),
      (error) => {
        assert.match(error.message, /offers no manual permission choice/)
        assert.match(error.message, /auto-approving permission mode "auto"/)
        return true
      },
    )
    assert.equal(received(logPath, 'session/prompt').length, 0)
    assert.equal(
      received(logPath, 'session/set_config_option').length,
      0,
      'without a manual choice there is nothing to switch to',
    )
    const pids = [...new Set(readLog(logPath).map((entry) => entry.pid))]
    await waitFor(() => pids.every(isDead), 'failed-setup connection release')
  })
})

test('a switch answered with the auto mode still active fails setup', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(
      mockLaunch('v2-auto-mode-ineffective', logPath),
      record,
      () => {},
    )
    await assert.rejects(
      adapter.send('hello'),
      (error) => {
        assert.match(error.message, /still active/)
        assert.match(error.message, /auto-approving permission mode "auto"/)
        return true
      },
    )
    assert.equal(received(logPath, 'session/prompt').length, 0)
    const pids = [...new Set(readLog(logPath).map((entry) => entry.pid))]
    await waitFor(() => pids.every(isDead), 'failed-setup connection release')
  })
})

test('a best-effort launch keeps running when the mode switch is rejected', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    // The bundled-Codex policy: the launch's mode is RocKIT's own choice,
    // so a rejected switch logs an activity and the prompts keep flowing.
    const adapter = new AcpAgentAdapter(
      mockLaunch('v2-auto-mode-reject', logPath, { manualApprovalPolicy: 'best-effort' }),
      record,
      () => {},
    )
    await adapter.send('hello')
    await waitFor(() => record.session.status === 'ready', 'turn completion')
    await shutdown(adapter, logPath)
    assert.equal(received(logPath, 'session/prompt').length, 1, 'the prompt was sent')
    const activity = record.session.messages
      .filter((message) => message.role === 'activity')
      .map((message) => message.text)
      .join('\n')
    assert.match(activity, /kept an auto-approving permission mode/)
  })
})

test('a v2 resume returning the auto mode is switched before any prompt', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd, { providerSessionId: 'sess-prev' })
    const adapter = new AcpAgentAdapter(mockLaunch('v2-resume-auto-mode', logPath), record, () => {})
    await adapter.send('hello')
    await waitFor(() => record.session.status === 'ready', 'turn completion')
    await shutdown(adapter, logPath)

    assert.equal(received(logPath, 'session/new').length, 0, 'the stored session was resumed')
    assert.equal(received(logPath, 'session/resume').length, 1)
    const switchRequest = received(logPath, 'session/set_config_option')[0]
    assert.ok(switchRequest, 'the resumed session mode was checked and switched')
    assert.equal(switchRequest.params.configId, 'mode')
    assert.equal(switchRequest.params.value, 'default')
    // The switch happens before the first prompt reaches the agent.
    const log = readLog(logPath).map((entry) => entry.message)
    const switchIndex = log.findIndex((message) => message.method === 'session/set_config_option')
    const promptIndex = log.findIndex((message) => message.method === 'session/prompt')
    assert.ok(switchIndex >= 0 && promptIndex > switchIndex, 'switch precedes the prompt')
  })
})

test('a v1 resume reporting yolo in the spec field is switched before any prompt', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd, { providerSessionId: 'sess-prev' })
    const adapter = new AcpAgentAdapter(mockLaunch('v1-resume-yolo', logPath), record, () => {})
    await adapter.send('hello')
    await waitFor(() => record.session.status === 'ready', 'turn completion')
    await shutdown(adapter, logPath)

    assert.equal(received(logPath, 'session/new').length, 0)
    const switchRequest = received(logPath, 'session/set_mode')[0]
    assert.ok(switchRequest, 'the resumed yolo mode was switched away')
    assert.equal(switchRequest.params.modeId, 'default')
    assert.equal(received(logPath, 'session/prompt').length, 1)
  })
})

test('a resume returning an unswitchable auto mode fails and never prompts', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd, { providerSessionId: 'sess-prev' })
    const adapter = new AcpAgentAdapter(
      mockLaunch('v2-resume-auto-mode-reject', logPath),
      record,
      () => {},
    )
    await assert.rejects(
      adapter.send('hello'),
      (error) => {
        assert.match(error.message, /cannot run with manual approvals/)
        assert.match(error.message, /auto-approving permission mode "auto"/)
        assert.match(error.message, /mode switch rejected by policy/)
        return true
      },
    )
    assert.equal(received(logPath, 'session/new').length, 0, 'the stored session was resumed')
    assert.equal(
      received(logPath, 'session/prompt').length,
      0,
      'no prompt is sent to a resumed auto-approving session',
    )
    const pids = [...new Set(readLog(logPath).map((entry) => entry.pid))]
    await waitFor(() => pids.every(isDead), 'failed-setup connection release')
  })
})

/**
 * A launch carrying the ZCode bridge's verified mode vocabulary: guarded
 * and edit auto-approve work (the official CLI's own permission checker
 * runs them through the yolo path / auto-allows file edits), so both are
 * classified like yolo and switched to the verified manual build mode,
 * while the read-only plan mode is verified safe to keep running in.
 */
function zcodeLaunch(mode, logPath, overrides = {}) {
  return mockLaunch(mode, logPath, {
    autoApprovingModeValues: ['guarded', 'edit'],
    manualModeValues: ['build'],
    safeModeValues: ['plan'],
    ...overrides,
  })
}

test('a ZCode bridge-shaped guarded session is switched to the verified manual build mode', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    // The published bridge sends BOTH the v1 modes state and the v2-shaped
    // configOptions in session/new; the switch goes through the v1 wire's
    // session/set_mode with the spec's modeId field.
    const adapter = new AcpAgentAdapter(zcodeLaunch('v1-zcode-guarded', logPath), record, () => {})
    await adapter.send('hello')
    await waitFor(() => record.session.status === 'ready', 'turn completion after mode switch')
    await shutdown(adapter, logPath)

    const switchRequest = received(logPath, 'session/set_mode')[0]
    assert.ok(switchRequest, 'the guarded mode was switched away')
    assert.equal(switchRequest.params.modeId, 'build', 'switched to the verified manual build')
    assert.equal(received(logPath, 'session/set_config_option').length, 0)
    assert.equal(received(logPath, 'session/prompt').length, 1)
    // The switch happens before the first prompt reaches the agent.
    const log = readLog(logPath).map((entry) => entry.message)
    const switchIndex = log.findIndex((message) => message.method === 'session/set_mode')
    const promptIndex = log.findIndex((message) => message.method === 'session/prompt')
    assert.ok(switchIndex >= 0 && promptIndex > switchIndex, 'switch precedes the prompt')
    const activity = record.session.messages.find(
      (message) => message.role === 'activity' && /approval mode set to build/.test(message.text),
    )
    assert.ok(activity, 'the manual switch was reported in the chat')
  })
})

test('a ZCode session sending only the v1 modes state is switched the same way', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(
      zcodeLaunch('v1-zcode-guarded-modes-only', logPath),
      record,
      () => {},
    )
    await adapter.send('hello')
    await waitFor(() => record.session.status === 'ready', 'turn completion after mode switch')
    await shutdown(adapter, logPath)

    const switchRequest = received(logPath, 'session/set_mode')[0]
    assert.ok(switchRequest, 'the modes-state guarded mode was switched away')
    assert.equal(switchRequest.params.modeId, 'build')
    assert.equal(received(logPath, 'session/prompt').length, 1)
  })
})

test('retained ZCode yolo and edit sessions are switched to build, not trusted', async () => {
  for (const peerMode of ['v1-zcode-yolo', 'v1-zcode-edit']) {
    await withTempLog(async (logPath, cwd) => {
      const record = makeRecord(cwd)
      const adapter = new AcpAgentAdapter(zcodeLaunch(peerMode, logPath), record, () => {})
      await adapter.send('hello')
      await waitFor(() => record.session.status === 'ready', `turn completion (${peerMode})`)
      await shutdown(adapter, logPath)

      const switchRequest = received(logPath, 'session/set_mode')[0]
      assert.ok(switchRequest, `${peerMode}: the auto-approving mode was switched away`)
      assert.equal(switchRequest.params.modeId, 'build')
      assert.equal(received(logPath, 'session/prompt').length, 1)
    })
  }
})

test('a ZCode session already in the manual build mode runs without a switch', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(zcodeLaunch('v1-zcode-build', logPath), record, () => {})
    await adapter.send('hello')
    await waitFor(() => record.session.status === 'ready', 'turn completion')
    await shutdown(adapter, logPath)

    assert.equal(received(logPath, 'session/set_mode').length, 0, 'no switch for a build session')
    assert.equal(received(logPath, 'session/set_config_option').length, 0)
    assert.equal(received(logPath, 'session/prompt').length, 1)
  })
})

test('a ZCode vocabulary without the verified manual mode fails closed', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(zcodeLaunch('v1-zcode-no-build', logPath), record, () => {})
    await assert.rejects(
      adapter.send('hello'),
      (error) => {
        assert.match(error.message, /cannot run with manual approvals/)
        assert.match(error.message, /auto-approving permission mode "guarded"/)
        assert.match(error.message, /offers no manual permission choice/)
        assert.match(error.message, /verified manual modes: build/)
        return true
      },
    )
    assert.equal(received(logPath, 'session/prompt').length, 0)
    assert.equal(
      received(logPath, 'session/set_mode').length,
      0,
      'without a verified manual choice there is nothing to switch to',
    )
    const pids = [...new Set(readLog(logPath).map((entry) => entry.pid))]
    await waitFor(() => pids.every(isDead), 'failed-setup connection release')
  })
})

test('a ZCode guarded session whose switch is rejected fails closed', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(zcodeLaunch('v1-zcode-reject', logPath), record, () => {})
    await assert.rejects(
      adapter.send('hello'),
      (error) => {
        assert.match(error.message, /cannot run with manual approvals/)
        assert.match(error.message, /auto-approving permission mode "guarded"/)
        assert.match(error.message, /manual permission choice "build"/)
        assert.match(error.message, /mode switch rejected by policy/)
        return true
      },
    )
    assert.equal(received(logPath, 'session/prompt').length, 0)
    const pids = [...new Set(readLog(logPath).map((entry) => entry.pid))]
    await waitFor(() => pids.every(isDead), 'failed-setup connection release')
  })
})

test('a v2 ZCode-shaped guarded session is switched with the response verified', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(zcodeLaunch('v2-zcode-guarded', logPath), record, () => {})
    await adapter.send('hello')
    await waitFor(() => record.session.status === 'ready', 'turn completion after mode switch')
    await shutdown(adapter, logPath)

    const switchRequest = received(logPath, 'session/set_config_option')[0]
    assert.ok(switchRequest, 'the guarded mode was switched away')
    assert.deepEqual(switchRequest.params, {
      sessionId: record.providerSessionId,
      configId: 'mode',
      value: 'build',
      type: 'id',
    })
    assert.equal(received(logPath, 'session/prompt').length, 1)
    const activity = record.session.messages.find(
      (message) => message.role === 'activity' && /approval mode set to build/.test(message.text),
    )
    assert.ok(activity, 'the verified switch was reported in the chat')
  })
})

test('a ZCode session with empty v1 configOptions still switches through its modes state', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    // The published bridge can send an empty configOptions array alongside
    // the v1 modes state: the modes state is the mode surface that
    // decides, so a guarded session must still be switched (or refused)
    // instead of silently running auto-approving behind the empty list.
    const adapter = new AcpAgentAdapter(
      zcodeLaunch('v1-zcode-guarded-empty-options', logPath),
      record,
      () => {},
    )
    await adapter.send('hello')
    await waitFor(
      () => record.session.status === 'ready',
      'turn completion after mode switch',
    )
    await shutdown(adapter, logPath)

    const switchRequest = received(logPath, 'session/set_mode')[0]
    assert.ok(switchRequest, 'the guarded mode from the modes state was switched away')
    assert.equal(switchRequest.params.modeId, 'build')
    assert.equal(received(logPath, 'session/prompt').length, 1)
  })
})

test('a v2 ZCode switch answered with an unverified mode fails closed', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(
      zcodeLaunch('v2-zcode-unexpected-mode', logPath),
      record,
      () => {},
    )
    await assert.rejects(adapter.send('hello'), (error) => {
      assert.match(error.message, /cannot run with manual approvals/)
      assert.match(error.message, /unverified permission mode "plan"/)
      return true
    })
    assert.equal(received(logPath, 'session/prompt').length, 0)
    const pids = [...new Set(readLog(logPath).map((entry) => entry.pid))]
    await waitFor(() => pids.every(isDead), 'failed-setup connection release')
  })
})

test('a v2 ZCode switch without mode confirmation fails closed', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(
      zcodeLaunch('v2-zcode-unconfirmed-mode', logPath),
      record,
      () => {},
    )
    await assert.rejects(adapter.send('hello'), (error) => {
      assert.match(error.message, /cannot run with manual approvals/)
      assert.match(error.message, /not confirmed/)
      return true
    })
    assert.equal(received(logPath, 'session/prompt').length, 0)
    const pids = [...new Set(readLog(logPath).map((entry) => entry.pid))]
    await waitFor(() => pids.every(isDead), 'failed-setup connection release')
  })
})

test('a v2 ZCode answer with empty configOptions and a v1 modes build fails closed', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    // The reproduced review shape: negotiated v2, and session/new answers
    // an EMPTY configOptions array alongside the v1 `modes` wire shape
    // reporting the manual "build". The v1 shape is not part of negotiated
    // v2, so the mode stays unconfirmed and the session fails closed
    // before any prompt — even though the v1-shaped state names a manual
    // value. The v1 fallback stays reserved for negotiated v1 wires (its
    // own test above).
    const adapter = new AcpAgentAdapter(
      zcodeLaunch('v2-zcode-empty-options', logPath),
      record,
      () => {},
    )
    try {
      await assert.rejects(adapter.send('hello'), (error) => {
        assert.match(error.message, /cannot run with manual approvals/)
        assert.match(error.message, /no permission-mode config option/)
        return true
      })
      await shutdown(adapter, logPath)
      assert.equal(
        received(logPath, 'session/prompt').length, 0,
        'no prompt left before the mode was confirmed',
      )
      assert.equal(
        received(logPath, 'session/set_config_option').length, 0,
        'no switch was attempted for unconfirmed mode state',
      )
    } finally {
      // Dispose even on an assertion failure: a resolved send would leave
      // the mock's pipes holding the test process open.
      adapter.dispose()
    }
  })
})

test('a ZCode session reporting a blank or unknown mode is switched to the verified manual build', async () => {
  await withTempLog(async (logPath, cwd) => {
    // The mode option is present, but its current value is blank (missing
    // or unstated by the peer) or outside the verified ladder (a custom
    // ZCODE_ACP_MODE): neither is confirmed safe, so the session is
    // switched to the verified manual build before any prompt — on both
    // wire versions and both session-setup paths.
    for (const peerMode of [
      'v1-zcode-blank',
      'v1-zcode-unknown',
      'v2-zcode-blank',
      'v2-zcode-unknown',
    ]) {
      fs.rmSync(logPath, { force: true })
      const record = makeRecord(cwd)
      const adapter = new AcpAgentAdapter(zcodeLaunch(peerMode, logPath), record, () => {})
      await adapter.send('hello')
      await waitFor(() => record.session.status === 'ready', `turn completion (${peerMode})`)
      await shutdown(adapter, logPath)

      const prompts = received(logPath, 'session/prompt')
      assert.equal(prompts.length, 1, `${peerMode}: exactly one prompt`)
      const v2 = peerMode.startsWith('v2-')
      const switches = received(logPath, v2 ? 'session/set_config_option' : 'session/set_mode')
      assert.equal(switches.length, 1, `${peerMode}: the unconfirmed mode was switched away`)
      assert.equal(
        v2 ? switches[0].params.value : switches[0].params.modeId,
        'build',
        `${peerMode}: switched to the verified manual build`,
      )
      const log = readLog(logPath).map((entry) => entry.message)
      const switchIndex = log.findIndex((message) =>
        v2 ? message.method === 'session/set_config_option' : message.method === 'session/set_mode',
      )
      const promptIndex = log.findIndex((message) => message.method === 'session/prompt')
      assert.ok(switchIndex >= 0 && promptIndex > switchIndex, `${peerMode}: switch precedes the prompt`)
      const activity = record.session.messages.find(
        (message) => message.role === 'activity' && /approval mode set to build/.test(message.text),
      )
      assert.ok(activity, `${peerMode}: the manual switch was reported in the chat`)
    }
  })
})

test('a ZCode resume reporting a blank mode is switched before any prompt', async () => {
  await withTempLog(async (logPath, cwd) => {
    for (const peerMode of ['v1-zcode-resume-blank', 'v2-zcode-resume-blank']) {
      fs.rmSync(logPath, { force: true })
      const record = makeRecord(cwd, { providerSessionId: 'stored-zcode-session' })
      const adapter = new AcpAgentAdapter(zcodeLaunch(peerMode, logPath), record, () => {})
      await adapter.send('hello')
      await waitFor(() => record.session.status === 'ready', `turn completion (${peerMode})`)
      await shutdown(adapter, logPath)

      // The resumed session reported a blank current mode; the resume path
      // applies the same switch-or-refuse rule as session/new.
      assert.equal(received(logPath, 'session/resume').length, 1, `${peerMode}: the stored session was resumed`)
      const v2 = peerMode.startsWith('v2-')
      const switches = received(logPath, v2 ? 'session/set_config_option' : 'session/set_mode')
      assert.equal(switches.length, 1, `${peerMode}: the blank resumed mode was switched away`)
      assert.equal(
        v2 ? switches[0].params.value : switches[0].params.modeId,
        'build',
        `${peerMode}: switched to the verified manual build`,
      )
      assert.equal(received(logPath, 'session/prompt').length, 1, `${peerMode}: exactly one prompt`)
    }
  })
})

test('a ZCode session already in the read-only plan mode is preserved', async () => {
  await withTempLog(async (logPath, cwd) => {
    // `plan` is read-only planning — more restrictive than the verified
    // manual build — so a session already in it keeps running untouched:
    // no switch request, and the prompt flows.
    for (const peerMode of ['v1-zcode-plan', 'v2-zcode-plan']) {
      fs.rmSync(logPath, { force: true })
      const record = makeRecord(cwd)
      const adapter = new AcpAgentAdapter(zcodeLaunch(peerMode, logPath), record, () => {})
      await adapter.send('hello')
      await waitFor(() => record.session.status === 'ready', `turn completion (${peerMode})`)
      await shutdown(adapter, logPath)

      assert.equal(
        received(logPath, 'session/set_mode').length,
        0,
        `${peerMode}: a plan session is never switched`,
      )
      assert.equal(
        received(logPath, 'session/set_config_option').length,
        0,
        `${peerMode}: a plan session is never switched (v2)`,
      )
      assert.equal(received(logPath, 'session/prompt').length, 1, `${peerMode}: the prompt flows`)
    }
  })
})

test('a ZCode session with an unconfirmed mode and no verified manual choice fails closed', async () => {
  await withTempLog(async (logPath, cwd) => {
    // The mode option reports an unverified custom mode and the vocabulary
    // offers none of the verified manual values: the session fails closed
    // and no prompt is ever sent — the unconfirmed value is never trusted
    // just because it is not auto-approving either.
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(zcodeLaunch('v1-zcode-unknown-no-build', logPath), record, () => {})
    await assert.rejects(
      adapter.send('hello'),
      (error) => {
        assert.match(error.message, /cannot run with manual approvals/)
        assert.match(error.message, /unverified permission mode "turbo"/)
        assert.match(error.message, /verified manual modes: build/)
        return true
      },
    )
    assert.equal(received(logPath, 'session/prompt').length, 0, 'zero prompts while unconfirmed')
    assert.equal(
      received(logPath, 'session/set_mode').length,
      0,
      'without a verified manual choice there is nothing to switch to',
    )
    const pids = [...new Set(readLog(logPath).map((entry) => entry.pid))]
    await waitFor(() => pids.every(isDead), 'failed-setup connection release')
  })
})

test('a retry after a streamed v2 process exit uses a distinct assistant row', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('exit-on-crash', logPath), record, () => {})
    try {
      // First turn: the v2 peer answers the prompt request (message
      // inserted), streams one partial message, then dies mid-turn — the
      // failure reaches the session through the process exit, not the
      // prompt answer.
      await adapter.send('please crash-now')
      await waitFor(() => record.session.status === 'error', 'error status after process exit')
      const partial = record.session.messages.find((message) => message.role === 'assistant')
      assert.ok(partial, 'the dead turn left its partial assistant row')
      assert.equal(partial.text, 'partial')
      assert.equal(partial.streaming, false, 'the partial row was finalized')

      // Retry: a fresh process reuses the same wire ids (messageId "m1"),
      // so only a reset of the per-connection stream state gives the
      // retried turn its own assistant row.
      await adapter.send('hello')
      await waitFor(() => record.session.status === 'ready', 'turn completion after retry')
      const assistants = record.session.messages.filter((message) => message.role === 'assistant')
      assert.equal(assistants.length, 2, 'the retry streamed into its own row')
      assert.deepEqual(
        assistants.map((message) => message.text),
        ['partial', 'Hello, world'],
        'no partialpartial concatenation on a shared row',
      )
      assert.notEqual(assistants[0].id, assistants[1].id)
    } finally {
      adapter.dispose()
    }
  })
})

test('a retry after a streamed v1 process exit uses distinct rows and activity', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('v1-exit-on-crash', logPath), record, () => {})
    try {
      // First turn: the v1 peer streams unkeyed chunks ("Hel"+"lo") and a
      // tool call, then dies mid-turn.
      await assert.rejects(adapter.send('please crash-now'), /exited \(code=3/)
      assert.equal(
        record.session.messages.filter((message) => message.role === 'assistant').length,
        1,
        'the dead turn left its partial assistant row',
      )

      // Retry: the fresh v1 process streams unkeyed chunks again and reuses
      // toolCallId "t1", so both the assistant row and the tool activity
      // must be distinct — never appended onto or merged with the dead
      // turn's entries.
      await adapter.send('hello')
      await waitFor(() => record.session.status === 'ready', 'turn completion after retry')
      const assistants = record.session.messages.filter((message) => message.role === 'assistant')
      assert.equal(assistants.length, 2, 'the retry streamed into its own row')
      assert.deepEqual(
        assistants.map((message) => message.text),
        ['Hello', 'Hello'],
        'no partialpartial concatenation on the shared unkeyed row',
      )
      assert.notEqual(assistants[0].id, assistants[1].id)
      const toolActivities = record.session.messages.filter(
        (message) => message.role === 'activity' && /Reading crate/.test(message.text),
      )
      assert.equal(toolActivities.length, 2, 'the retried turn got its own tool activity row')
      assert.notEqual(toolActivities[0].id, toolActivities[1].id)
    } finally {
      adapter.dispose()
    }
  })
})

test('a retry after a streamed v1 prompt error reuses the connection with distinct rows', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('v1-prompt-error', logPath), record, () => {})
    try {
      // First turn: the v1 peer streams one partial chunk, then fails the
      // session/prompt request itself with a JSON-RPC error while staying
      // alive — the failure reaches the session through the prompt answer,
      // not a process exit, so the connection is NOT released.
      await assert.rejects(adapter.send('hello'), /the v1 turn failed/)
      const partial = record.session.messages.find((message) => message.role === 'assistant')
      assert.ok(partial, 'the failed turn left its partial assistant row')
      assert.equal(partial.text, 'partial')
      assert.equal(partial.streaming, false, 'the partial row was finalized')

      // Retry on the SAME connection: the peer is still serving it, so
      // only the failure-path reset of the per-connection stream state
      // gives the retried turn its own rows.
      await adapter.send('try again')
      await waitFor(() => record.session.status === 'ready', 'turn completion after retry')
      const assistants = record.session.messages.filter((message) => message.role === 'assistant')
      assert.equal(assistants.length, 2, 'the retry streamed into its own row')
      assert.deepEqual(
        assistants.map((message) => message.text),
        ['partial', 'Hello'],
        'no partialnext concatenation on the shared unkeyed row',
      )
      assert.notEqual(assistants[0].id, assistants[1].id)
      const toolActivities = record.session.messages.filter(
        (message) => message.role === 'activity' && /Reading crate/.test(message.text),
      )
      assert.equal(toolActivities.length, 1, 'the retried turn got its own tool activity row')

      // The connection really was reused: one negotiation, one session,
      // and both prompts handled by the same peer process.
      const promptPids = [...new Set(received(logPath, 'session/prompt').map((entry) => entry.pid))]
      assert.equal(promptPids.length, 1, 'both turns ran on the same live connection')
      const finalSessionPeer = received(logPath, 'session/new')[0]
      assert.equal(finalSessionPeer.pid, promptPids[0])
    } finally {
      adapter.dispose()
    }
  })
})

test('a fresh session after a v1 peer exit receives the RocKIT context again', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    // A v1 peer WITHOUT the systemPrompt capability: the RocKIT workspace
    // context can only ride along with a session's first prompt.
    const adapter = new AcpAgentAdapter(mockLaunch('v1-no-sysprompt-crash', logPath), record, () => {})
    // The dispatch admission the chat service performs: the user's
    // transcript row is admitted from the caller's own text, so this is
    // the displayed user transcript for the turns below.
    const admittedUserTexts = []
    const send = (text) => adapter.send(text, () => admittedUserTexts.push(text))
    try {
      await send('hello')
      await waitFor(() => record.session.status === 'ready', 'first turn completion')

      // The peer exits mid-turn; the fresh connection cannot resume the
      // dead process's session, so the retry creates a NEW provider
      // session — which has never received the workspace context.
      await assert.rejects(send('please crash-now'), /exited \(code=3/)
      await send('hello again')
      await waitFor(() => record.session.status === 'ready', 'turn completion after reconnect')

      const prompts = received(logPath, 'session/prompt')
      assert.equal(prompts.length, 3, 'one prompt per turn')
      const contextBlock = {
        type: 'text',
        text: ROCKIT_AGENT_CONTEXT_PROMPT,
        annotations: { audience: ['assistant'] },
      }
      assert.deepEqual(prompts[0].params.prompt[0], contextBlock, 'the first session got the context')
      assert.deepEqual(
        prompts[1].params.prompt,
        [{ type: 'text', text: 'please crash-now' }],
        'the same session is not re-sent the context',
      )
      assert.deepEqual(
        prompts[2].params.prompt[0],
        contextBlock,
        'the NEW session got the context again after the peer exit',
      )
      assert.ok(
        prompts[2].params.prompt[1].text.includes('hello again'),
        'the retried prompt text rides along after the context block',
      )
      assert.equal(received(logPath, 'session/new').length, 2, 'a fresh session per live connection')

      // The context stays out of the displayed user transcript: the
      // admitted rows carry only what the user typed.
      assert.deepEqual(
        admittedUserTexts,
        ['hello', 'please crash-now', 'hello again'],
        'three dispatched prompts, three admitted user rows',
      )
      for (const text of admittedUserTexts) {
        assert.ok(!text.includes('RO-Crate data steward'), 'no workspace context in a user row')
      }
    } finally {
      adapter.dispose()
    }
  })
})

test('stdout split mid-multibyte-character is decoded incrementally, not corrupted', async () => {
  // Two JSON lines whose text contains multibyte characters; the child
  // writes a first chunk ending inside the em dash of line 1, then the
  // rest after a gap, so the transport receives a partial UTF-8 sequence
  // at a chunk boundary. Per-chunk Buffer.toString would corrupt it into
  // replacement characters; incremental decoding must reassemble it, with
  // the newline framing of both lines preserved.
  const text = 'höllo wörld — 你好，世界'
  const line1 = `${JSON.stringify({ jsonrpc: '2.0', method: 'first', params: { text } })}\n`
  const line2 = `${JSON.stringify({ jsonrpc: '2.0', method: 'second', params: { text } })}\n`
  const bytes = Buffer.from(line1 + line2, 'utf8')
  const splitAt = bytes.indexOf(Buffer.from('—', 'utf8')) + 1
  assert.ok(
    splitAt > 0 && splitAt < bytes.length,
    'the split lands inside a multibyte sequence',
  )
  const script = `
    const bytes = Buffer.from(${JSON.stringify(bytes.toString('base64'))}, 'base64')
    process.stdout.write(bytes.slice(0, ${splitAt}))
    setTimeout(() => process.stdout.write(bytes.slice(${splitAt})), 50)
  `
  const rpc = new JsonRpcChildProcess(
    process.execPath,
    ['-e', script],
    os.tmpdir(),
    process.env,
  )
  const receivedMessages = new Promise((resolve, reject) => {
    const messages = []
    rpc.on('message', (message) => {
      messages.push(message)
      if (messages.length === 2) {
        resolve(messages)
      }
    })
    rpc.on('exit', () =>
      reject(new Error('the process exited before both messages arrived')),
    )
    setTimeout(
      () => reject(new Error('timed out waiting for the messages')),
      5000,
    ).unref()
  })
  const messages = await receivedMessages
  assert.equal(messages[0].method, 'first')
  assert.equal(messages[0].params.text, text, 'the first line text is intact')
  assert.equal(messages[1].method, 'second')
  assert.equal(messages[1].params.text, text, 'the second line text is intact')
  rpc.dispose()
})

test('a protocol handler failure reports the error without echoing the frame as stderr', async () => {
  const frame = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {} })
  const rpc = new JsonRpcChildProcess(
    process.execPath,
    ['-e', `process.stdout.write(${JSON.stringify(`${frame}\n`)})`],
    os.tmpdir(),
    process.env,
  )
  const stderr = []
  rpc.on('stderr', (line) => stderr.push(line))
  rpc.on('message', () => { throw new Error('handler failed') })
  try {
    const error = await new Promise((resolve, reject) => {
      rpc.on('error', resolve)
      setTimeout(() => reject(new Error('timed out waiting for the handler error')), 5000).unref()
    })
    assert.match(error.message, /handler failed/)
    assert.deepEqual(stderr, [])
  } finally {
    rpc.dispose()
  }
})

test('an agent reporting an untrusted workspace surfaces the launch trust hint', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(
      mockLaunch('trust-refused', logPath, {
        workspaceTrustHint: 'Run `gemini` in the crate directory once and choose "Trust folder".',
      }),
      record,
      () => {},
    )
    await adapter.send('hello')
    await waitFor(() => record.session.status === 'ready', 'turn completion')
    await shutdown(adapter, logPath)
    // The turn itself still completes: an untrusted folder is a restricted
    // mode, not a crash — the hint is the actionable feedback.
    const trustMessages = record.session.messages.filter(
      (message) =>
        message.role === 'error' && /reports this workspace is not trusted/.test(message.text),
    )
    assert.equal(trustMessages.length, 1, 'exactly one trust notice')
    assert.match(trustMessages[0].text, /Trust folder/)
    assert.match(trustMessages[0].text, /RO-Crate MCP tools stay disabled/)
  })
})

test('a fatal untrusted-workspace exit decorates the startup error with the hint', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(
      mockLaunch('trust-fatal', logPath, {
        workspaceTrustHint: 'Run `gemini` in the crate directory once and choose "Trust folder".',
      }),
      record,
      () => {},
    )
    await assert.rejects(
      adapter.send('hello'),
      (error) => {
        assert.match(error.message, /failed to start/)
        assert.match(error.message, /Trust folder/, 'the trust hint rides the startup failure')
        return true
      },
    )
  })
})

test('trust-refusal output without a launch hint stays a plain activity entry', async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('trust-refused', logPath), record, () => {})
    await adapter.send('hello')
    await waitFor(() => record.session.status === 'ready', 'turn completion')
    await shutdown(adapter, logPath)
    assert.equal(
      record.session.messages.filter((message) => message.role === 'error').length,
      0,
      'no trust notice without a provider hint',
    )
  })
})

test('windows cmd shims launch through cmd.exe with explicit quoting', () => {
  const shim = resolveJsonRpcLaunch(
    'C:\\Program Files\\My Agents\\opencode.cmd',
    ['acp'],
    'win32',
  )
  assert.equal(shim.command, 'cmd.exe')
  assert.deepEqual(shim.args, [
    '/d',
    '/s',
    '/c',
    '""C:\\Program Files\\My Agents\\opencode.cmd" acp"',
  ])
  assert.equal(shim.windowsVerbatimArguments, true)

  const exe = resolveJsonRpcLaunch('C:\\Program Files\\My Agents\\opencode.exe', ['acp'], 'win32')
  assert.equal(exe.command, 'C:\\Program Files\\My Agents\\opencode.exe')
  assert.deepEqual(exe.args, ['acp'])
  assert.equal(exe.windowsVerbatimArguments, undefined)

  const posix = resolveJsonRpcLaunch('/opt/homebrew/bin/opencode', ['acp'], 'linux')
  assert.equal(posix.command, '/opt/homebrew/bin/opencode')
  assert.deepEqual(posix.args, ['acp'])
})

// ---------------------------------------------------------------------------
// Process-tree cleanup for daemonized helpers (#27724 checkpoint 3).
//
// These tests track only processes they own: the launched mock adapter and
// the detached helper it spawns from a dedicated fixture, identified by a
// unique per-run marker in the command line. Nothing is matched by process
// name and no pid is acted on after its identity changed.
// ---------------------------------------------------------------------------

/** Builds a fake /proc view: stat lines keyed by pid. */
function fakeProc(statByPid) {
  return {
    readdir: (dir) => (dir === '/proc' ? Object.keys(statByPid) : []),
    readFile: (file) => {
      const match = /^\/proc\/(\d+)\/stat$/.exec(file)
      const stat = match ? statByPid[match[1]] : undefined
      if (stat === undefined) {
        throw new Error(`ENOENT: ${file}`)
      }
      return stat
    },
  }
}

/** A /proc/<pid>/stat line with the given comm, ppid, and start time. */
function statLine(pid, comm, ppid, startTime) {
  // Field 22 (starttime) lands at index 19 after the comm field; the exact
  // values of the fields in between do not matter to the parser.
  const tail = ['S', ppid, 300, 300, 0, -1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, startTime, 0, 0]
  return `${pid} (${comm}) ${tail.join(' ')}`
}

test('collectDescendantPids walks /proc parent chains, even with tricky comm fields', () => {
  const proc = fakeProc({
    1: statLine(1, 'systemd', 0, 10),
    300: statLine(300, 'mock agent', 1, 20),
    10: statLine(10, 'helper (weird) name', 300, 30),
    11: statLine(11, 'nested daemon', 10, 40),
    21: statLine(21, 'deep daemon', 11, 50),
    20: statLine(20, 'unrelated child of init', 1, 60),
  })
  assert.deepEqual(collectDescendantPids(300, proc.readdir, proc.readFile).sort((a, b) => a - b), [10, 11, 21])
  assert.deepEqual(collectDescendantPids(10, proc.readdir, proc.readFile), [11, 21])
  assert.deepEqual(collectDescendantPids(20, proc.readdir, proc.readFile), [])
  // Unavailable /proc (non-Linux): no descendants, callers fall back to
  // process-group signaling.
  assert.deepEqual(
    collectDescendantPids(300, () => {
      throw new Error('ENOENT: /proc')
    }, proc.readFile),
    [],
  )
})

test('process identity tracking detects PID reuse before a delayed kill', () => {
  const beforeReuse = fakeProc({ 4242: statLine(4242, 'daemon helper', 300, 111) })
  const afterReuse = fakeProc({ 4242: statLine(4242, 'someone else', 1, 999) })
  assert.equal(readProcessStartTime(4242, beforeReuse.readFile), 111)
  assert.equal(isSameOwnedProcess({ pid: 4242, startTime: 111 }, beforeReuse.readFile), true)
  assert.equal(
    isSameOwnedProcess({ pid: 4242, startTime: 111 }, afterReuse.readFile),
    false,
    'a reused pid with a new start time is never signaled',
  )
  assert.equal(
    readProcessStartTime(4243, beforeReuse.readFile),
    undefined,
    'a dead pid has no start time',
  )
  assert.equal(
    isSameOwnedProcess({ pid: 4242 }, afterReuse.readFile),
    true,
    'without a start time (non-Linux) the check stays best effort',
  )
})

/**
 * Finds the detached helper's readiness line: the helper itself writes it
 * once its script runs and any signal trap is armed. Tests must not dispose
 * before it appears — a SIGTERM during Node startup kills the helper before
 * a trap exists, which would make trap coverage a race.
 */
async function waitForReadyDaemon(logPath) {
  let daemon
  await waitFor(
    () => {
      daemon = readLog(logPath).find((entry) => entry.daemon && entry.ready)
      return Boolean(daemon)
    },
    'detached helper readiness',
  )
  const spawned = readLog(logPath).find((entry) => entry.daemon && entry.pid === daemon.pid)
  assert.equal(
    typeof spawned?.marker, 'string',
    'the mock logged the spawn of the helper that reported readiness',
  )
  assert.equal(spawned.marker, daemon.marker, 'marker agreement between mock and helper')
  return daemon
}

// The live daemon identity checks below inspect /proc/<pid>/cmdline and
// start times. On Windows they report every helper as absent; running them
// there would produce false passes (and a few false failures).
test('normal close kills a daemonized helper that left the process group', { skip: process.platform !== 'linux' }, async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('daemonize', logPath), record, () => {})
    try {
      await adapter.send('hello')
      await waitFor(() => record.session.status === 'ready', 'turn completion')
      const daemon = await waitForReadyDaemon(logPath)
      const mockPid = readLog(logPath).find((entry) => !entry.daemon).pid
      assert.equal(isOwnedMarkerAlive(daemon.pid, daemon.marker), true, 'the helper runs detached')

      adapter.dispose()

      // The SIGTERM at close time reaches the helper through /proc
      // enumeration; a process-group signal alone could not.
      await waitFor(
        () => !isOwnedMarkerAlive(daemon.pid, daemon.marker),
        'daemonized helper killed by graceful close',
      )
      await waitFor(() => isDead(mockPid), 'mock agent killed by graceful close')
    } finally {
      adapter.dispose()
    }
  })
})

test('a provider that exits on session/close leaves no detached helper behind', { skip: process.platform !== 'linux' }, async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(
      mockLaunch('daemonize-exit-on-close', logPath),
      record,
      () => {},
    )
    try {
      await adapter.send('hello')
      await waitFor(() => record.session.status === 'ready', 'turn completion')
      const daemon = await waitForReadyDaemon(logPath)
      const mockPid = readLog(logPath).find((entry) => !entry.daemon).pid
      assert.equal(isOwnedMarkerAlive(daemon.pid, daemon.marker), true, 'the helper runs detached')

      adapter.dispose()

      // The root exits on the protocol close by itself and never answers,
      // so disposal runs with the root already gone: no tree walk could
      // find the reparented helper anymore — only the identity captured
      // BEFORE session/close can still reach it, and dispose kills it
      // safely by that identity.
      await waitFor(() => isDead(mockPid), 'root exited on the protocol close')
      await waitFor(
        () => !isOwnedMarkerAlive(daemon.pid, daemon.marker),
        'helper killed by its pre-close captured identity',
      )
    } finally {
      adapter.dispose()
    }
  })
})

test('a daemon that traps SIGTERM is killed by the bounded follow-up', { skip: process.platform !== 'linux' }, async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('daemonize', logPath), record, () => {})
    try {
      // "ignore-term" makes the mock spawn a helper that traps SIGTERM; the
      // prompt must not contain "hold", which would keep the turn running.
      await adapter.send('please ignore-term entirely')
      await waitFor(() => record.session.status === 'ready', 'turn completion')
      const daemon = await waitForReadyDaemon(logPath)
      assert.equal(isOwnedMarkerAlive(daemon.pid, daemon.marker), true)

      adapter.dispose()

      // The helper ignores the initial SIGTERM; the identity-verified SIGKILL
      // after the close grace period must still end it.
      await waitFor(
        () => !isOwnedMarkerAlive(daemon.pid, daemon.marker),
        'trapping helper killed by the bounded follow-up',
        5000,
      )
    } finally {
      adapter.dispose()
    }
  })
})

test('the synchronous shutdown kill reaches daemonized helpers', { skip: process.platform !== 'linux' }, async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('daemonize', logPath), record, () => {})
    try {
      await adapter.send('hello')
      await waitFor(() => record.session.status === 'ready', 'turn completion')
      const daemon = await waitForReadyDaemon(logPath)
      const mockPid = readLog(logPath).find((entry) => !entry.daemon).pid
      assert.equal(isOwnedMarkerAlive(daemon.pid, daemon.marker), true)

      adapter.disposeForShutdown()

      await waitFor(() => isDead(mockPid), 'mock agent killed synchronously')
      await waitFor(
        () => !isOwnedMarkerAlive(daemon.pid, daemon.marker),
        'daemonized helper killed synchronously',
      )
    } finally {
      adapter.disposeForShutdown()
    }
  })
})

test('a helper daemonized during a turn is not stranded when the root crashes', { skip: process.platform !== 'linux' }, async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('daemonize-crash', logPath), record, () => {})
    // An unrelated long-running process this test owns directly (its
    // parent is the test runner, never the agent root): the crash cleanup
    // must never reach it — only pids under the agent root, by parentage,
    // captured into start-time-verified identities, are ever signaled.
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1 << 30)'], {
      stdio: 'ignore',
    })
    try {
      // The turn spawns the detached helper and holds (the v2 prompt
      // request resolves on insertion; the turn itself keeps running),
      // then the ROOT crashes unannounced mid-turn — no protocol close
      // ever happens. The periodic descendant watch captured the helper's
      // identity while the root was still walkable: that identity is the
      // only thing that can still reach the reparented helper, because a
      // group signal cannot (it daemonized into its own process group).
      await adapter.send('please hold this turn while the helper works')
      const daemon = await waitForReadyDaemon(logPath)
      assert.equal(isOwnedMarkerAlive(daemon.pid, daemon.marker), true, 'the helper runs detached')
      await waitFor(
        () => record.session.status === 'error',
        'the root crashed mid-turn while the turn was running',
        8000,
      )
      const mockPid = readLog(logPath).find((entry) => !entry.daemon).pid
      await waitFor(() => isDead(mockPid), 'the crashed root is gone')

      adapter.dispose()

      await waitFor(
        () => !isOwnedMarkerAlive(daemon.pid, daemon.marker),
        'the crash-time captured identity killed the reparented helper',
      )
      assert.equal(isDead(unrelated.pid), false, 'an unrelated process is never touched')
    } finally {
      adapter.dispose()
      try {
        process.kill(unrelated.pid, 'SIGKILL')
      } catch {}
    }
  })
})

test('closing a chat and quitting immediately still kills the daemonized helper', { skip: process.platform !== 'linux' }, async () => {
  await withTempLog(async (logPath, cwd) => {
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('daemonize', logPath), record, () => {})
    try {
      await adapter.send('hello')
      await waitFor(() => record.session.status === 'ready', 'turn completion')
      const daemon = await waitForReadyDaemon(logPath)
      const mockPid = readLog(logPath).find((entry) => !entry.daemon).pid
      assert.equal(isOwnedMarkerAlive(daemon.pid, daemon.marker), true)

      // Graceful close: the root gets SIGTERM and exits, the helper is
      // captured by identity, and the follow-up kill is only an unref'd
      // timer away.
      adapter.dispose()
      await waitFor(() => isDead(mockPid), 'root exited after graceful close')

      // The application quits before the 2s follow-up could run. The exit
      // hook must still kill the retained helper: its root is gone, so it
      // was reparented and no tree walk from the root could find it.
      killAllJsonRpcProcessesForExit()

      await waitFor(
        () => !isOwnedMarkerAlive(daemon.pid, daemon.marker),
        'retained helper killed by the exit sweep',
        // The pre-fix behavior kept the helper alive until the unref'd 2s
        // follow-up timer; this window stays well below it so the
        // regression is caught deterministically.
        1000,
      )
    } finally {
      adapter.dispose()
      killAllJsonRpcProcessesForExit()
    }
  })
})

test('a root that traps SIGTERM is killed by the real exit hook after close-and-quit', { skip: process.platform !== 'linux' }, async () => {
  await withTempLog(async (logPath, cwd) => {
    // A standalone "backend" process drives a real mock agent whose ROOT
    // and detached helper BOTH trap SIGTERM, closes the chat, and exits
    // immediately — before the unref'd 2s follow-up kill could ever run.
    // The transport's real `process.on('exit')` hook must kill both through
    // the retained identities; this test observes it from outside, through
    // the actual exit path rather than a direct sweep call.
    const runner = spawn(
      process.execPath,
      [path.join(__dirname, 'fixtures', 'exit-hook-runner.js'), logPath, cwd],
      { stdio: 'ignore' },
    )
    const runnerExited = new Promise((resolve) => runner.on('exit', (code) => resolve(code)))
    const code = await Promise.race([runnerExited, sleep(20000).then(() => null)])
    assert.notEqual(code, null, 'the backend runner exited on its own')

    const entries = readLog(logPath)
    const daemon = entries.find((entry) => entry.daemon && entry.ready)
    const mock = entries.find((entry) => !entry.daemon && entry.message)
    assert.ok(daemon, 'the detached helper reported readiness')
    assert.ok(mock, 'the mock logged its pid')
    // Both processes trap SIGTERM and survive the graceful close (and the
    // helper's root, the mock, also never exits on the closed stdin pipe),
    // so only the exit hook's identity-checked kills can have ended them.
    await waitFor(
      () => !isOwnedMarkerAlive(daemon.pid, daemon.marker),
      'detached helper killed by the real exit hook',
      5000,
    )
    await waitFor(
      () => !isOwnedMarkerAlive(mock.pid, 'daemonize-root-term'),
      'trapping root killed by the real exit hook',
      5000,
    )
  })
})

test('a closed root is retained until its exit event releases it', { skip: process.platform !== 'linux' }, async () => {
  await withTempLog(async (logPath, cwd) => {
    const before = retainedOwnedProcessCount()
    const rpc = new JsonRpcChildProcess(
      process.execPath,
      [MOCK_AGENT, 'v2', logPath],
      cwd,
      process.env,
    )
    try {
      await rpc.request('initialize', {
        protocolVersion: 2,
        capabilities: {},
        info: { name: 'rockit', title: 'RocKIT', version: 'test' },
      })
      const pid = readLog(logPath)[0].pid
      assert.equal(isDead(pid), false)

      // Graceful close while the root is alive: the root identity is
      // retained so the exit sweep can still reach a trapping survivor.
      rpc.dispose()
      await waitFor(
        () => retainedOwnedProcessCount() > before,
        'the live root was retained at close',
      )

      // The root does not trap SIGTERM, so it exits — and the moment its
      // exit event fires, the retained entry is released: the pid may be
      // recycled from then on, so it can never be signaled again.
      await waitFor(() => isDead(pid), 'root exited after graceful close')
      await waitFor(
        () => retainedOwnedProcessCount() === before,
        'the closed root was released by its exit event',
      )
    } finally {
      rpc.dispose()
    }
  })
})

test('an already-exited root is never retained or signaled by pid again', async () => {
  await withTempLog(async (logPath, cwd) => {
    const before = retainedOwnedProcessCount()
    // A process that exits on its own, before any disposal: its pid may be
    // recycled by the OS from the moment it is reaped.
    const rpc = new JsonRpcChildProcess(
      process.execPath,
      ['-e', 'process.exit(0)'],
      cwd,
      process.env,
    )
    await new Promise((resolve) => rpc.on('exit', resolve))

    // Disposing and hard-killing the dead chat must do nothing by pid: no
    // retained reference, no group signal, no throw.
    rpc.dispose()
    rpc.killTreeSync()
    killAllJsonRpcProcessesForExit()
    assert.equal(
      retainedOwnedProcessCount(),
      before,
      'an exited root is never retained in the long-lived cleanup registry',
    )
  })
})

test('retained helper identities do not accumulate across self-exiting closes', { skip: process.platform !== 'linux' }, async () => {
  await withTempLog(async (logPath, cwd) => {
    // Repeated self-exiting protocol closes (the root exits on
    // session/close, the helper is killed by its pre-close captured
    // identity) must not grow the retained-identity registry: every dead
    // identity is pruned — immediately where the death is already
    // observable, and once more after the close follow-up window — so the
    // count returns to its baseline after each cycle.
    const baseline = retainedOwnedProcessCount()
    for (let cycle = 0; cycle < 3; cycle += 1) {
      fs.rmSync(logPath, { force: true })
      const record = makeRecord(cwd)
      const adapter = new AcpAgentAdapter(
        mockLaunch('daemonize-exit-on-close', logPath),
        record,
        () => {},
      )
      try {
        await adapter.send('hello')
        await waitFor(() => record.session.status === 'ready', `turn completion (cycle ${cycle})`)
        const daemon = await waitForReadyDaemon(logPath)
        assert.equal(isOwnedMarkerAlive(daemon.pid, daemon.marker), true, `helper alive (cycle ${cycle})`)

        adapter.dispose()

        await waitFor(
          () => !isOwnedMarkerAlive(daemon.pid, daemon.marker),
          `helper killed by its captured identity (cycle ${cycle})`,
        )
        await waitFor(
          () => retainedOwnedProcessCount() === baseline,
          `dead retained identities pruned after the self-exiting close (cycle ${cycle})`,
          6000,
        )
      } finally {
        adapter.dispose()
      }
    }
    assert.equal(
      retainedOwnedProcessCount(),
      baseline,
      'three self-exiting close cycles left no growing retained identity count',
    )
  })
})

test('a live retained helper identity is never pruned', { skip: process.platform !== 'linux' }, async () => {
  await withTempLog(async (logPath, cwd) => {
    // Identity safety of the prune: a helper that still lives after the
    // close (it traps SIGTERM) keeps its retained identity until the
    // bounded follow-up actually kills it — pruning must never drop a
    // live entry early, or the exit sweep would lose its only safe reach
    // to a surviving owned daemon.
    const baseline = retainedOwnedProcessCount()
    const record = makeRecord(cwd)
    const adapter = new AcpAgentAdapter(mockLaunch('daemonize', logPath), record, () => {})
    try {
      await adapter.send('please ignore-term entirely')
      await waitFor(() => record.session.status === 'ready', 'turn completion')
      const daemon = await waitForReadyDaemon(logPath)
      assert.equal(isOwnedMarkerAlive(daemon.pid, daemon.marker), true)

      adapter.dispose()

      // The helper survives the close-time SIGTERM; while it lives, its
      // identity stays retained.
      await waitFor(
        () => retainedOwnedProcessCount() > baseline,
        'the surviving helper is retained after the close',
      )
      assert.equal(isOwnedMarkerAlive(daemon.pid, daemon.marker), true, 'the helper still traps SIGTERM')

      // The bounded follow-up kills it, and only then is the identity
      // pruned (by the follow-up's prune or the delayed prune).
      await waitFor(
        () => !isOwnedMarkerAlive(daemon.pid, daemon.marker),
        'trapping helper killed by the bounded follow-up',
        6000,
      )
      await waitFor(
        () => retainedOwnedProcessCount() === baseline,
        'the dead helper identity was pruned',
        6000,
      )
    } finally {
      adapter.dispose()
    }
  })
})

// ---------------------------------------------------------------------------
// Non-Linux POSIX close path: bounded synchronous group kill (#27724 final
// review). Without /proc there is no kernel identity a delayed signal could
// verify, so those closes signal the still-owned process group synchronously
// and bounded, and identity-less roots are never retained.
// ---------------------------------------------------------------------------

test('only verifiable (start-time) identities may use delayed signaling', () => {
  assert.equal(hasVerifiableProcessIdentity(undefined), false, 'no ref at all')
  assert.equal(
    hasVerifiableProcessIdentity({ pid: 123 }),
    false,
    'an identity-less ref (non-Linux) must never reach a delayed signal',
  )
  assert.equal(
    hasVerifiableProcessIdentity({ pid: 123, startTime: 456 }),
    true,
    'a /proc start-time identity verifies',
  )
})

test('the synchronous group kill terminates a stubborn group within its bound', () => {
  const signals = []
  let alive = true
  let delayed = 0
  killOwnedProcessGroupSync(4242, {
    graceMs: 50,
    stepMs: 5,
    groupAlive: () => alive,
    sendSignal: (target, signal) => signals.push({ target, signal }),
    delay: () => {
      delayed += 1
      // The group dies partway through the grace period.
      if (delayed === 3) {
        alive = false
      }
    },
  })
  assert.deepEqual(signals, [
    { target: -4242, signal: 'SIGTERM' },
  ], 'the group got its SIGTERM and died inside the grace period')
  assert.ok(delayed >= 3, 'the grace loop actually waited')
})

test('the synchronous group kill escalates to SIGKILL when the group traps SIGTERM', () => {
  const signals = []
  killOwnedProcessGroupSync(777, {
    graceMs: 20,
    stepMs: 5,
    // The group never dies: only the bounded escalation can end it.
    groupAlive: () => true,
    sendSignal: (target, signal) => signals.push({ target, signal }),
    delay: () => undefined,
  })
  assert.deepEqual(signals, [
    { target: -777, signal: 'SIGTERM' },
    { target: -777, signal: 'SIGKILL' },
  ], 'a stubborn group gets exactly the escalation, bounded to one kill signal')
})

test('an already-gone group gets one best-effort root signal and nothing delayed', () => {
  const signals = []
  killOwnedProcessGroupSync(31337, {
    groupAlive: () => false,
    sendSignal: (target, signal) => signals.push({ target, signal }),
    delay: () => {
      throw new Error('no delay may run for a gone group')
    },
  })
  assert.deepEqual(signals, [{ target: 31337, signal: 'SIGTERM' }])
})

test('a group signal that finds no group falls back to the owned root pid', () => {
  const signals = []
  let groupGone = false
  killOwnedProcessGroupSync(999, {
    graceMs: 10,
    groupAlive: () => !groupGone,
    sendSignal: (target, signal) => {
      signals.push({ target, signal })
      if (target < 0) {
        // ESRCH: the group vanished between the liveness check and the
        // signal — the root pid itself is the fallback, and with the group
        // gone there is nothing left to escalate to.
        groupGone = true
        throw new Error('ESRCH')
      }
    },
    delay: () => undefined,
  })
  assert.deepEqual(signals, [
    { target: -999, signal: 'SIGTERM' },
    { target: 999, signal: 'SIGTERM' },
  ], 'the failed group signal fell back to the root pid, once')
})

test('the synchronous group kill is bounded by the grace period, never by the group', () => {
  const signals = []
  const started = Date.now()
  // A group that never dies, with the real synchronous delay: the call
  // must return within the grace period plus a small margin, having sent
  // exactly one escalation.
  killOwnedProcessGroupSync(555, {
    graceMs: 50,
    stepMs: 5,
    groupAlive: () => true,
    sendSignal: (target, signal) => signals.push({ target, signal }),
  })
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 45, `the grace period was actually waited (${elapsed}ms)`)
  assert.ok(elapsed < 2000, `the kill stayed bounded by its grace period (${elapsed}ms)`)
  assert.deepEqual(
    signals.map((entry) => entry.signal),
    ['SIGTERM', 'SIGKILL'],
    'exactly one escalation after the bounded grace',
  )
})
