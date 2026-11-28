#!/usr/bin/env node
'use strict'

// Exit-hook exercise for the agent-launcher cleanup tests (ticket #27724).
//
// usage: node exit-hook-runner.js <log-path> <cwd>
//
// Stands in for the RocKIT backend process: it drives one real ACP
// subprocess (the mock agent in `daemonize-root-term` mode, whose root AND
// detached helper both trap SIGTERM), closes the chat (transport dispose),
// and exits immediately — long before the unref'd 2s follow-up kill could
// ever run. The transport's real `process.on('exit')` hook must kill both
// trapping processes through the retained identities; the parent test
// verifies that from outside this process.

const fs = require('fs')
const path = require('path')
const { JsonRpcChildProcess } = require('../../lib/node/json-rpc-child-process')

const logPath = process.argv[2]
const cwd = process.argv[3]
const mockAgent = path.join(__dirname, 'mock-acp-agent.js')

function readLog() {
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

async function main() {
  const rpc = new JsonRpcChildProcess(
    process.execPath,
    [mockAgent, 'daemonize-root-term', logPath],
    cwd,
    process.env,
  )
  await rpc.request('initialize', {
    protocolVersion: 2,
    capabilities: {},
    info: { name: 'rockit', title: 'RocKIT', version: 'test' },
  })
  const started = await rpc.request('session/new', { cwd, mcpServers: [] })
  // The prompt drives the mock to spawn its detached helper and arm its own
  // SIGTERM trap; the turn itself finishes immediately.
  rpc.request('session/prompt', {
    sessionId: started.sessionId,
    prompt: [{ type: 'text', text: 'please root-ignore-term' }],
  }).catch(() => undefined)
  // Wait until the helper reported readiness (its trap is armed) and the
  // mock logged its own pid.
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    const entries = readLog()
    if (
      entries.some((entry) => entry.daemon && entry.ready) &&
      entries.some((entry) => entry.pid && !entry.daemon && entry.message)
    ) {
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  // Chat close followed immediately by application exit: the graceful
  // SIGTERM cannot end either process (both trap it) and the unref'd 2s
  // follow-up timer dies with this process, so only the exit hook's
  // retained-identity sweep can still kill them.
  rpc.dispose()
  process.exit(0)
}

main().catch(() => process.exit(1))
