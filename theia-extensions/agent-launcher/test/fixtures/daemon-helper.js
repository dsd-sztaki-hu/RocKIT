#!/usr/bin/env node
'use strict'

// Detached helper process for agent-launcher cleanup tests (ticket #27724).
//
// usage: node daemon-helper.js <marker> [ignore-term] [--ready-log=<path>]
//
// Stands in for daemonized agent helpers such as OpenCode's private
// `opencode serve`: it is spawned detached (its own process group, no stdio)
// and stays alive until signaled. The marker is a per-test unique string, so
// tests can verify the exact owned process identity through
// /proc/<pid>/cmdline and never mistake a reused pid for their helper.
//
//   <marker>          unique argv marker; also set as the process title
//   ignore-term       installs a SIGTERM handler so only SIGKILL ends it,
//                     exercising the bounded follow-up kill
//   --ready-log=<p>   appends a readiness line once the script runs and any
//                     signal trap is armed. Tests wait for this line before
//                     disposing: a SIGTERM delivered during Node startup
//                     would kill the process before the trap exists, so
//                     without the handshake the trap coverage is a race.

const fs = require('fs')

const marker = process.argv[2]
if (!marker) {
  process.exit(2)
}
const readyLog = process.argv.find((arg) => arg.startsWith('--ready-log='))

if (process.argv.includes('ignore-term')) {
  process.on('SIGTERM', () => undefined)
}

if (readyLog) {
  try {
    fs.appendFileSync(
      readyLog.slice('--ready-log='.length),
      `${JSON.stringify({ pid: process.pid, daemon: true, ready: true, marker })}\n`,
    )
  } catch {}
}

process.title = marker

// Sleep forever; the default SIGTERM disposition ends the process unless
// ignore-term was requested.
setInterval(() => undefined, 1 << 30)
