#!/usr/bin/env node
'use strict'

// Mock ACP agent for agent-launcher tests (ticket #27724).
//
// usage: node mock-acp-agent.js <mode> <log-path>
//
// Speaks newline-delimited JSON-RPC on stdio like a real ACP agent. Every
// received message is appended to <log-path> as one JSON line with the
// process pid, so tests can assert the negotiation dance across fresh
// connections.
//
// Modes:
//   v2                 ACP v2 peer (session, mcp.stdio, systemPrompt; resume
//                      answers -32002 for sessionId "gone-session")
//   v1                 v1-only peer: any initialize answers protocolVersion 1
//                      with v1 agentCapabilities incl. resume/close/systemPrompt
//   v1-no-close        v1 peer without the close capability
//   v1-no-resume       v1 peer without the resume capability
//   v2-no-sysprompt    v2 peer without the systemPrompt capability
//   v1-no-sysprompt    v1 peer without the systemPrompt capability
//   reject-v2          rejects a v2 initialize with -32022, accepts v1
//   hang-init          v2 peer that never answers initialize
//   ignore-cancel      v2 peer that holds the turn and ignores session/cancel
//   request-permission v2 peer that asks session/request_permission before
//                      finishing the turn; completes after a selected option,
//                      ends cancelled after a cancelled outcome
//   auth-error         v2 peer whose prompt fails with an auth-required error
//   daemonize          v2 peer that spawns a detached helper in its own
//                      process group (like OpenCode's private server) on the
//                      first prompt; logs the helper pid and marker
//   exit-during-turn   v2 peer that exits mid-prompt (code 3)
//   v1-exit-during-turn v1 peer that exits while session/prompt is pending
//   fail-session-new   v2 peer whose session/new fails with -32603
//   v2-auto-mode       v2 peer whose session starts in the auto-approving
//                      permission mode and offers a manual choice
//   v1-yolo-mode       v1 peer whose session starts in mode "yolo"
//   v2-manual-mode     v2 peer already starting in the manual mode
//   v2-auto-mode-reject v2 auto-mode peer whose set_config_option fails
//                      with -32603
//   v2-auto-mode-no-choice v2 auto-mode peer offering no manual choice
//                      (only auto/bypass values)
//   v2-auto-mode-ineffective v2 auto-mode peer that answers the switch
//                      with the auto mode still current
//   v2-resume-auto-mode v2 peer whose session/resume returns the auto
//                      mode state (switch works, like v2-auto-mode)
//   v2-resume-auto-mode-reject v2 peer whose session/resume returns the
//                      auto mode state and whose set_config_option fails
//   v1-resume-yolo     v1 peer whose session/resume returns modes with
//                      currentModeId "yolo" (v1 spec field); set_mode works
//   trust-refused      v2 peer that logs Gemini-style untrusted-folder
//                      stderr lines but otherwise behaves like v2
//   trust-fatal        v2 peer that logs an untrusted-workspace stderr line
//                      and exits before answering initialize
//   v1-no-mcp          v1 peer advertising mcpCapabilities.http:false (the
//                      stock pi-acp shape: accepts and drops session MCP
//                      servers)
//   v1-mcp             v1 peer advertising mcpCapabilities.http:true (the
//                      MCP-forwarding pi-acp build shape)
//   v2-no-mcp          v2 peer whose session capabilities omit mcp
//
// Prompt text containing "hold" keeps the turn running until session/cancel.

const fs = require('fs')
const { spawn } = require('child_process')
const path = require('path')

const mode = process.argv[2] || 'v2'
const logPath = process.argv[3]

function logReceived(message) {
  if (logPath) {
    fs.appendFileSync(
      logPath,
      `${JSON.stringify({ pid: process.pid, cwd: process.cwd(), message })}\n`,
    )
  }
}

function logDaemon(daemonPid, marker) {
  if (logPath) {
    fs.appendFileSync(
      logPath,
      `${JSON.stringify({ pid: daemonPid, daemon: true, marker })}\n`,
    )
  }
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function replyError(id, code, messageText, data) {
  const error = { code, message: messageText }
  if (data !== undefined) {
    error.data = data
  }
  send({ jsonrpc: '2.0', id, error })
}

function notify(method, params) {
  send({ jsonrpc: '2.0', method, params })
}

const V1_MODES = new Set([
  'v1',
  'v1-no-close',
  'v1-no-resume',
  'v1-no-sysprompt',
  'reject-v2',
  'v1-exit-during-turn',
  'v1-yolo-mode',
  'v1-resume-yolo',
  'v1-no-mcp',
  'v1-mcp',
])
const IS_V1_PEER = V1_MODES.has(mode)

function initializeResult() {
  if (IS_V1_PEER) {
    const sessionCapabilities = {}
    if (mode !== 'v1-no-sysprompt') {
      sessionCapabilities.systemPrompt = {}
    }
    if (mode !== 'v1-no-resume') {
      sessionCapabilities.resume = {}
    }
    if (mode !== 'v1-no-close') {
      sessionCapabilities.close = {}
    }
    const agentCapabilities = { sessionCapabilities }
    if (mode === 'v1-no-mcp' || mode === 'v1-mcp') {
      // The pi-acp capability shapes: the stock adapter accepts the ACP
      // mcpServers but advertises http:false (it never wires them to the
      // agent), the MCP-forwarding builds advertise http:true.
      agentCapabilities.mcpCapabilities =
        mode === 'v1-mcp' ? { http: true, sse: false } : { http: false, sse: false }
    }
    return {
      protocolVersion: 1,
      agentInfo: { name: 'mock-agent', version: '1.0.0' },
      agentCapabilities,
      authMethods: [],
    }
  }
  const session = { mcp: { stdio: {} }, resume: {} }
  if (mode === 'v2-no-mcp') {
    delete session.mcp
  }
  if (mode !== 'v2-no-sysprompt') {
    session.systemPrompt = {}
  }
  return {
    protocolVersion: 2,
    info: { name: 'mock-agent', title: 'Mock Agent', version: '1.0.0' },
    capabilities: { session },
    authMethods: [],
  }
}

let sessionId = `mock-${process.pid}`
let cancelled = false
let holding = false
let pendingPromptId = null
let permissionRequestId = null
let daemonSpawned = false
/** The session's permission-mode option state (mode modes). */
let modeOptions = null

function sessionNewResult() {
  if (mode === 'v2-auto-mode' || mode === 'v2-auto-mode-reject') {
    modeOptions = [
      {
        configId: 'mode',
        type: 'select',
        currentValue: 'auto',
        options: [
          { value: 'default', name: 'Manual', description: 'Always ask before making changes' },
          { value: 'auto', name: 'Auto', description: 'Agent handles permission decisions' },
          { value: 'bypassPermissions', name: 'Bypass permissions' },
        ],
      },
    ]
    return { sessionId, configOptions: modeOptions }
  }
  if (mode === 'v2-auto-mode-no-choice') {
    modeOptions = [
      {
        configId: 'mode',
        type: 'select',
        currentValue: 'auto',
        options: [
          { value: 'auto', name: 'Auto', description: 'Agent handles permission decisions' },
          { value: 'bypassPermissions', name: 'Bypass permissions' },
        ],
      },
    ]
    return { sessionId, configOptions: modeOptions }
  }
  if (mode === 'v2-auto-mode-ineffective') {
    modeOptions = [
      {
        configId: 'mode',
        type: 'select',
        currentValue: 'auto',
        options: [
          { value: 'default', name: 'Manual', description: 'Always ask before making changes' },
          { value: 'auto', name: 'Auto', description: 'Agent handles permission decisions' },
        ],
      },
    ]
    return { sessionId, configOptions: modeOptions }
  }
  if (mode === 'v2-manual-mode') {
    modeOptions = [
      {
        configId: 'mode',
        type: 'select',
        currentValue: 'default',
        options: [
          { value: 'default', name: 'Manual', description: 'Always ask before making changes' },
          { value: 'auto', name: 'Auto' },
        ],
      },
    ]
    return { sessionId, configOptions: modeOptions }
  }
  if (mode === 'v1-yolo-mode') {
    return {
      sessionId,
      modes: {
        availableModes: [
          { id: 'default', name: 'Default', description: 'Prompts for approval' },
          { id: 'yolo', name: 'YOLO', description: 'Auto-approves all tools' },
        ],
        currentMode: 'yolo',
      },
    }
  }
  if (mode === 'v1-resume-yolo') {
    return { sessionId }
  }
  return { sessionId }
}

/** Mode state a `session/resume` response returns for the resume tests. */
function sessionResumeResult() {
  if (mode === 'v2-resume-auto-mode' || mode === 'v2-resume-auto-mode-reject') {
    modeOptions = [
      {
        configId: 'mode',
        type: 'select',
        currentValue: 'auto',
        options: [
          { value: 'default', name: 'Manual', description: 'Always ask before making changes' },
          { value: 'auto', name: 'Auto', description: 'Agent handles permission decisions' },
        ],
      },
    ]
    return { configOptions: modeOptions }
  }
  if (mode === 'v1-resume-yolo') {
    return {
      modes: {
        availableModes: [
          { id: 'default', name: 'Default', description: 'Prompts for approval' },
          { id: 'yolo', name: 'YOLO', description: 'Auto-approves all tools' },
        ],
        // The v1 spec field name.
        currentModeId: 'yolo',
      },
    }
  }
  return {}
}

function spawnDaemonHelper(ignoreTerm) {
  const marker = `rockit-mock-daemon-${process.pid}-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 8)}`
  const helper = spawn(
    process.execPath,
    [
      path.join(__dirname, 'daemon-helper.js'),
      marker,
      ...(ignoreTerm ? ['ignore-term'] : []),
      ...(logPath ? [`--ready-log=${logPath}`] : []),
    ],
    {
      // Own process group and no stdio: exactly how daemonized agent helpers
      // escape a process-group signal.
      detached: true,
      stdio: 'ignore',
    },
  )
  helper.unref()
  daemonSpawned = true
  logDaemon(helper.pid, marker)
  return helper.pid
}

function update(updateBody) {
  notify('session/update', { sessionId, update: updateBody })
}

function requestPermission() {
  permissionRequestId = `perm-${process.pid}`
  send({
    jsonrpc: '2.0',
    id: permissionRequestId,
    method: 'session/request_permission',
    params: {
      sessionId,
      options: [
        { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'always', kind: 'allow_always', name: 'Always allow' },
        { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
      ],
    },
  })
}

function handleClientResponse(message) {
  if (message.id === permissionRequestId) {
    permissionRequestId = null
    const outcome = message.result && message.result.outcome
    if (outcome && outcome.outcome === 'selected' && outcome.optionId !== 'reject') {
      finishTurn('end_turn')
    } else {
      finishTurn('cancelled')
    }
  }
}

function promptText(message) {
  const blocks = (message.params && message.params.prompt) || []
  const text = blocks.map((block) => (block && block.type === 'text' ? block.text : '')).join('')
  return text
}

function runTurn(message) {
  pendingPromptId = message.id
  const text = promptText(message)
  const wantsHold = text.includes('hold')
  if (mode === 'daemonize' && !daemonSpawned) {
    // Prompt text containing "ignore-term" spawns a helper that traps
    // SIGTERM, so only the bounded follow-up kill can end it.
    spawnDaemonHelper(text.includes('ignore-term'))
  }
  if (mode === 'request-permission') {
    reply(message.id, { messageId: `msg-${message.id}` })
    update({ sessionUpdate: 'state_update', state: 'running' })
    requestPermission()
    return
  }
  if (mode === 'auth-error') {
    replyError(
      message.id,
      -32000,
      'Authentication required. Run `opencode auth login` first.',
      { errorName: 'auth_required' },
    )
    return
  }
  if (!IS_V1_PEER) {
    reply(message.id, { messageId: `msg-${message.id}` })
    update({ sessionUpdate: 'state_update', state: 'running' })
    if (mode === 'exit-during-turn') {
      update({
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm1',
        content: { type: 'text', text: 'partial' },
      })
      process.exit(3)
    }
    if (wantsHold && !cancelled) {
      holding = true
      return
    }
    finishTurn(cancelled ? 'cancelled' : 'end_turn')
    return
  }
  // v1: stream without messageId, create tool calls with `tool_call`.
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hel' } })
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'lo' } })
  update({
    sessionUpdate: 'tool_call',
    toolCallId: 't1',
    title: 'Reading crate',
    kind: 'read',
    status: 'pending',
  })
  update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' })
  if (mode === 'v1-exit-during-turn') {
    process.exit(3)
  }
  if (wantsHold && !cancelled) {
    holding = true
    return
  }
  reply(message.id, { stopReason: cancelled ? 'cancelled' : 'end_turn' })
}

function finishTurn(stopReason) {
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
  update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 't1',
    title: 'Reading crate',
    kind: 'read',
    status: 'pending',
  })
  update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' })
  update({
    sessionUpdate: 'agent_message',
    messageId: 'm1',
    content: [{ type: 'text', text: 'Hello, world' }],
  })
  update({ sessionUpdate: 'state_update', state: 'idle', stopReason })
}

function handleMessage(message) {
  logReceived(message)
  if (
    message.id !== undefined &&
    message.id !== null &&
    (message.result !== undefined || message.error !== undefined)
  ) {
    handleClientResponse(message)
    return
  }
  switch (message.method) {
    case 'initialize': {
      if (mode === 'hang-init') {
        return
      }
      const requested = message.params && message.params.protocolVersion
      if (mode === 'reject-v2' && requested === 2) {
        replyError(message.id, -32022, 'Unsupported protocol version')
        return
      }
      if (mode === 'trust-fatal') {
        // Gemini-style fatal trust refusal: report the untrusted workspace
        // on stderr, then die before answering.
        process.stderr.write(
          'FatalUntrustedWorkspaceError: Gemini CLI is not running in a trusted directory. To proceed, either use `--skip-trust`, set the `GEMINI_CLI_TRUST_WORKSPACE=true` environment variable, or trust this directory in interactive mode.\n',
        )
        process.exit(1)
      }
      if (mode === 'trust-refused') {
        // Gemini CLI 0.71.1-style non-fatal trust refusal: the session runs
        // in a restricted mode and logs why crate capabilities are skipped.
        process.stderr.write(
          'Skipping project agents due to untrusted folder. To enable, ensure that the project root is trusted.\n',
        )
        process.stderr.write('Project hooks disabled because the folder is not trusted.\n')
      }
      reply(message.id, initializeResult())
      return
    }
    case 'session/new':
      if (mode === 'fail-session-new') {
        replyError(message.id, -32603, 'session setup failed')
        return
      }
      if (message.params && typeof message.params.cwd === 'string') {
        sessionId = `mock-${process.pid}-${message.params.cwd.includes(' ') ? 'spaced' : 'plain'}`
      }
      reply(message.id, sessionNewResult())
      return
    case 'session/set_config_option': {
      if (!Array.isArray(modeOptions)) {
        replyError(message.id, -32601, 'Method not found')
        return
      }
      if (mode === 'v2-auto-mode-reject' || mode === 'v2-resume-auto-mode-reject') {
        replyError(message.id, -32603, 'mode switch rejected by policy')
        return
      }
      const option = modeOptions.find((entry) => entry.configId === message.params.configId)
      if (!option) {
        replyError(message.id, -32602, 'Unknown config option')
        return
      }
      // The ineffective variant answers successfully but keeps reporting
      // the auto-approving mode as current.
      if (mode !== 'v2-auto-mode-ineffective') {
        option.currentValue = message.params.value
      }
      notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'config_option_update', configOptions: modeOptions },
      })
      reply(message.id, { configOptions: modeOptions })
      return
    }
    case 'session/set_mode': {
      if (mode !== 'v1-yolo-mode' && mode !== 'v1-resume-yolo') {
        replyError(message.id, -32601, 'Method not found')
        return
      }
      reply(message.id, {})
      return
    }
    case 'session/resume':
      if (message.params && message.params.sessionId === 'gone-session') {
        replyError(message.id, -32002, 'Session not found')
        return
      }
      sessionId = (message.params && message.params.sessionId) || sessionId
      reply(message.id, sessionResumeResult())
      return
    case 'session/prompt':
      runTurn(message)
      return
    case 'session/cancel':
      if (mode === 'ignore-cancel') {
        return
      }
      cancelled = true
      if (holding) {
        holding = false
        if (IS_V1_PEER) {
          reply(pendingPromptId, { stopReason: 'cancelled' })
        } else {
          update({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'cancelled' })
        }
      }
      return
    case 'session/close':
      if (mode === 'v1-no-close') {
        replyError(message.id, -32601, 'Method not found')
        return
      }
      reply(message.id, {})
      return
    default:
      if (message.id !== undefined) {
        replyError(message.id, -32601, `Method not found: ${message.method}`)
      }
  }
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  while (true) {
    const lineEnd = buffer.indexOf('\n')
    if (lineEnd < 0) return
    const line = buffer.slice(0, lineEnd).replace(/\r$/, '').trim()
    buffer = buffer.slice(lineEnd + 1)
    if (!line) continue
    try {
      handleMessage(JSON.parse(line))
    } catch {
      // Ignore malformed test input.
    }
  }
})
process.stdin.on('end', () => process.exit(0))
