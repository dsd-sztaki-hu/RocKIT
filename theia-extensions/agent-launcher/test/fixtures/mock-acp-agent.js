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
//   exit-during-turn   v2 peer that exits mid-prompt (code 3)
//   v1-exit-during-turn v1 peer that exits while session/prompt is pending
//   fail-session-new   v2 peer whose session/new fails with -32603
//
// Prompt text containing "hold" keeps the turn running until session/cancel.

const fs = require('fs')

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

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function replyError(id, code, messageText) {
  send({ jsonrpc: '2.0', id, error: { code, message: messageText } })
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
    return {
      protocolVersion: 1,
      agentInfo: { name: 'mock-agent', version: '1.0.0' },
      agentCapabilities: { sessionCapabilities },
      authMethods: [],
    }
  }
  const session = { mcp: { stdio: {} }, resume: {} }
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

function update(updateBody) {
  notify('session/update', { sessionId, update: updateBody })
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
      reply(message.id, IS_V1_PEER ? { sessionId } : { sessionId })
      return
    case 'session/resume':
      if (message.params && message.params.sessionId === 'gone-session') {
        replyError(message.id, -32002, 'Session not found')
        return
      }
      sessionId = (message.params && message.params.sessionId) || sessionId
      reply(message.id, {})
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
