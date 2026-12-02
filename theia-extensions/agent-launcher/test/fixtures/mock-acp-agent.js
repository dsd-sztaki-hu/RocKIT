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
//   reject-v2-internal rejects a v2 initialize with -32603 (not a version
//                      rejection; must not trigger a v1 retry), accepts v1
//   slow-init          v2 peer that answers initialize after 600ms (tests
//                      stopping while setup is pending)
//   slow-init-v1       v1-only peer with the same 600ms initialize delay
//   slow-init-reject   v2 peer that answers initialize with -32603 after
//                      600ms (a stop lands first; the late rejection must
//                      finish the stopped send as stopped, not as an error)
//   hang-init          v2 peer that never answers initialize
//   ignore-cancel      v2 peer that holds the turn and ignores session/cancel
//   request-permission v2 peer that asks session/request_permission (with
//                      title/description/subject) before finishing the turn;
//                      completes after a selected option, ends cancelled
//                      after a cancelled outcome
//   v1-request-permission v1 peer asking permission with the v1 toolCall
//                      parameter; the prompt response arrives after the
//                      permission outcome
//   permission-wrong-session v2 peer asking permission for a different
//                      sessionId (the client must reject it, never surface
//                      or answer it); the turn then ends cancelled
//   permission-cancel-request v2 peer that withdraws its permission request
//                      with $/cancel_request and ends the turn cancelled
//   permission-overlap v2 peer that replaces its permission request with a
//                      second one carrying the same option ids (stale clicks
//                      on the first card must never answer the second)
//   permission-reconnect v2 peer asking permission under a FIXED wire
//                      request id and exiting while the first request is
//                      still pending (a reconnect then re-asks under the
//                      same wire id; only the RocKIT-generated UI token can
//                      tell the requests apart)
//   auth-error         v2 peer whose prompt fails with an auth-required error
//   auth-error-session-new v2 peer whose session/new fails with an
//                      auth-required error
//   auth-error-init    v2 peer whose initialize fails with an auth-required
//                      error (the client must surface the sign-in hint and
//                      must not retry over v1)
//   auth-error-init-v1 peer that rejects the v2 initialize with -32022 and
//                      fails the v1 initialize with an auth-required error
//                      (the combined negotiation failure keeps the hint)
//   auth-error-init-v1-structured like auth-error-init-v1, but the v1 leg's
//                      message text does not look like an auth failure —
//                      only the structured data.errorName says auth_required
//                      (the hint must come from the structured signal)
//   auth-methods       v2 peer advertising authMethods and answering auth/login
//   auth-methods-slow  v2 peer advertising authMethods whose initialize is
//                      delayed 300ms and whose auth/login answer is delayed
//                      400ms (tests sends serialized behind a pending
//                      sign-in over a slow negotiation)
//   v1-auth-methods    v1 peer advertising authMethods and answering
//                      authenticate
//   daemonize          v2 peer that spawns a detached helper in its own
//                      process group (like OpenCode's private server) on the
//                      first prompt; logs the helper pid and marker
//   daemonize-root-term v2 peer like daemonize whose ROOT also traps
//                      SIGTERM (prompt text containing "root-ignore-term")
//                      and never exits on stdin end: close-then-quit can
//                      only be cleaned up by the exit hook's retained
//                      identities
//   daemonize-exit-on-close v2 peer that spawns a detached helper on the
//                      first prompt and exits by itself on session/close
//                      (without answering): the helper is reparented, so
//                      only the identity captured BEFORE the close can
//                      still reach it
//   daemonize-crash   v2 peer that spawns a detached helper on the first
//                      prompt, then crashes mid-turn (code 3) after a
//                      delay long enough for the client's periodic
//                      descendant watch to capture the helper identity
//   v1-prompt-error   v1 peer whose FIRST session/prompt streams a partial
//                      chunk and then fails with -32603 while staying
//                      alive: the retry reuses the same connection
//   v1-no-sysprompt-crash v1 peer without the systemPrompt capability that
//                      exits mid-turn on "crash-now" and refuses to resume
//                      a dead peer's session id (fresh process, -32002),
//                      forcing a new session on reconnect
//   exit-during-turn   v2 peer that exits mid-prompt (code 3)
//   v1-exit-during-turn v1 peer that exits while session/prompt is pending
//   exit-on-crash      v2 peer that exits mid-prompt (code 3) only when the
//                      prompt text contains "crash-now"; every other prompt
//                      completes a normal turn (retry-after-exit tests)
//   v1-exit-on-crash   v1 peer with the same crash-now-gated mid-turn exit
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
//   v2-category-mode   v2 peer whose mode option uses the standardized
//                      category "mode" with an arbitrary configId and
//                      grouped option values
//   v1-zcode-guarded  v1 peer shaped like the published ZCode bridge: the
//                      session starts in mode "guarded" and session/new
//                      carries BOTH the v1 modes state and the v2-shaped
//                      configOptions (id/category "mode") over the
//                      plan/build/edit/guarded/yolo vocabulary
//   v1-zcode-guarded-modes-only the same peer sending only the v1 modes
//                      state (spec field currentModeId "guarded"), no
//                      configOptions
//   v1-zcode-guarded-empty-options the same peer sending an EMPTY
//                      configOptions array alongside the modes state (the
//                      modes state must decide the mode classification)
//   v1-zcode-yolo     bridge-shaped peer starting in "yolo"
//   v1-zcode-edit     bridge-shaped peer starting in "edit" (the real CLI
//                      auto-allows file-edit tools in edit mode)
//   v1-zcode-build    bridge-shaped peer already starting in the verified
//                      manual "build" mode
//   v1-zcode-no-build bridge-shaped peer starting in "guarded" whose
//                      vocabulary omits "build" (nothing manual to switch to)
//   v1-zcode-reject   bridge-shaped peer whose session/set_mode fails
//   v2-zcode-guarded  v2 peer with the bridge's configOptions shape
//                      starting in "guarded" (the switch is verified
//                      through the set_config_option response)
//   v2-zcode-unexpected-mode v2 ZCode-shaped peer whose set_config_option
//                      answer reports a different unverified mode ("plan")
//                      still current
//   v2-zcode-unconfirmed-mode v2 ZCode-shaped peer whose set_config_option
//                      answer carries no mode state at all (the switch
//                      cannot be confirmed from the answer)
//   v2-zcode-empty-options v2 ZCode-shaped peer whose session/new sends an
//                      EMPTY configOptions array alongside the v1 modes
//                      state reporting the manual "build" — on v2 the mode
//                      must be confirmed through the config option, so the
//                      session fails closed instead of trusting the v1
//                      wire shape
//   v1/v2-zcode-blank bridge-shaped peer whose session reports a BLANK
//                      current mode (missing or unstated)
//   v1/v2-zcode-unknown bridge-shaped peer reporting a mode outside the
//                      ladder ("turbo", also offered in the vocabulary —
//                      a custom ZCODE_ACP_MODE)
//   v1/v2-zcode-plan bridge-shaped peer already in the read-only "plan"
//                      mode (more restrictive than build; preserved)
//   v1-zcode-unknown-no-build bridge-shaped peer reporting "turbo" whose
//                      vocabulary offers no verified manual mode
//   v1/v2-zcode-resume-blank bridge-shaped peer whose session/resume
//                      reports a blank current mode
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
//   v2-http-mcp        v2 peer advertising session.mcp.http only (no stdio):
//                      a build that mounts HTTP servers but cannot receive
//                      RocKIT's stdio RO-Crate proxy — must fail closed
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
  'v1-models',
  'v1-no-close',
  'v1-no-resume',
  'v1-no-sysprompt',
  'reject-v2',
  'slow-init-v1',
  'v1-exit-during-turn',
  'v1-exit-on-crash',
  'v1-yolo-mode',
  'v1-resume-yolo',
  'v1-no-mcp',
  'v1-mcp',
  'v1-request-permission',
  'v1-auth-methods',
  'v1-zcode-guarded',
  'v1-zcode-guarded-modes-only',
  'v1-zcode-guarded-empty-options',
  'v1-zcode-yolo',
  'v1-zcode-edit',
  'v1-zcode-build',
  'v1-zcode-no-build',
  'v1-zcode-reject',
  'v1-zcode-blank',
  'v1-zcode-unknown',
  'v1-zcode-plan',
  'v1-zcode-unknown-no-build',
  'v1-zcode-resume-blank',
  'v1-prompt-error',
  'v1-no-sysprompt-crash',
])
const IS_V1_PEER = V1_MODES.has(mode)

/**
 * ZCode-bridge-shaped mode fixtures: the vocabulary the published bridge
 * advertises (plan/build/edit/guarded/yolo), the initial mode each variant
 * starts in, and whether the switch should fail. `modesOnly` sends just the
 * v1 modes state (no configOptions); `emptyConfigOptions` sends an empty
 * configOptions array alongside the modes state (the modes state must
 * decide); `vocabulary` narrows the offered values (the no-build variant);
 * `unexpectedSwitchMode` answers a v2 switch with a different unverified
 * mode still current; `unconfirmedSwitch` answers a v2 switch with no mode
 * state at all; `initial: ''` reports a blank current mode (missing or
 * unstated by the peer); `initial: 'turbo'` reports a mode outside the
 * ladder (a custom ZCODE_ACP_MODE), optionally offered in the vocabulary;
 * `resumeInitial` makes session/resume report that mode instead, so the
 * switch-or-refuse rule is exercised on the resume path too.
 */
const ZCODE_VOCABULARY = ['plan', 'build', 'edit', 'guarded', 'yolo']
const ZCODE_MODE_SPECS = {
  'v1-zcode-guarded': { initial: 'guarded' },
  'v1-zcode-guarded-modes-only': { initial: 'guarded', modesOnly: true },
  'v1-zcode-guarded-empty-options': { initial: 'guarded', emptyConfigOptions: true },
  'v1-zcode-yolo': { initial: 'yolo' },
  'v1-zcode-edit': { initial: 'edit' },
  'v1-zcode-build': { initial: 'build' },
  'v1-zcode-no-build': { initial: 'guarded', vocabulary: ['plan', 'edit', 'guarded', 'yolo'] },
  'v1-zcode-reject': { initial: 'guarded', rejectSwitch: true },
  'v2-zcode-guarded': { initial: 'guarded' },
  'v2-zcode-unexpected-mode': { initial: 'guarded', unexpectedSwitchMode: 'plan' },
  'v2-zcode-unconfirmed-mode': { initial: 'guarded', unconfirmedSwitch: true },
  'v2-zcode-empty-options': { initial: 'build', emptyConfigOptions: true },
  'v1-zcode-blank': { initial: '' },
  'v1-zcode-unknown': { initial: 'turbo', vocabulary: [...ZCODE_VOCABULARY, 'turbo'] },
  'v1-zcode-plan': { initial: 'plan' },
  'v1-zcode-unknown-no-build': {
    initial: 'turbo',
    vocabulary: ['plan', 'edit', 'guarded', 'yolo', 'turbo'],
  },
  'v2-zcode-blank': { initial: '' },
  'v2-zcode-unknown': { initial: 'turbo', vocabulary: [...ZCODE_VOCABULARY, 'turbo'] },
  'v2-zcode-plan': { initial: 'plan' },
  'v1-zcode-resume-blank': { initial: 'guarded', resumeInitial: '' },
  'v2-zcode-resume-blank': { initial: 'guarded', resumeInitial: '' },
}
const ZCODE_MODE_SPEC = ZCODE_MODE_SPECS[mode]
/** Mutable mode state for the ZCode-shaped fixtures (follows switches). */
const zcodeModeState = {
  modes: undefined,
  configOptions: undefined,
}
/** Modes whose initialize answer is delayed to test stops during setup. */
const SLOW_INIT_MODES = new Set(['slow-init', 'slow-init-v1'])
/** How long a slow-init peer delays its initialize answer. */
const SLOW_INIT_DELAY_MS = 600
/** Modes whose delayed initialize answer is the -32603 rejection. */
const SLOW_INIT_REJECT_MODES = new Set(['slow-init-reject'])
/** How long an auth-methods-slow peer delays initialize / auth answers. */
const SLOW_AUTH_INIT_DELAY_MS = 300
const SLOW_AUTH_LOGIN_DELAY_MS = 400

function initializeResult() {
  if (IS_V1_PEER) {
    const sessionCapabilities = {}
    if (mode !== 'v1-no-sysprompt' && mode !== 'v1-no-sysprompt-crash') {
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
    const result = {
      protocolVersion: 1,
      agentInfo: { name: 'mock-agent', version: '1.0.0' },
      agentCapabilities,
      authMethods: [],
    }
    if (mode === 'v1-auth-methods') {
      // v1 auth methods carry `id`; no `type` means an agent-side method.
      result.authMethods = [
        { id: 'chat-gpt', name: 'ChatGPT', description: 'Use ChatGPT to authenticate' },
        { id: 'api-key', name: 'API Key' },
      ]
    }
    return result
  }
  const session = { mcp: { stdio: {} }, resume: {} }
  if (mode === 'v2-no-mcp') {
    delete session.mcp
  }
  if (mode === 'v2-http-mcp') {
    // An HTTP-only build: it mounts HTTP MCP servers, so it advertises the
    // transport, but it cannot receive RocKIT's stdio RO-Crate proxy.
    session.mcp = { http: {} }
  }
  if (mode !== 'v2-no-sysprompt') {
    session.systemPrompt = {}
  }
  const result = {
    protocolVersion: 2,
    info: { name: 'mock-agent', title: 'Mock Agent', version: '1.0.0' },
    capabilities: { session },
    authMethods: [],
  }
  if (mode === 'auth-methods' || mode === 'auth-methods-slow') {
    // The bundled Codex adapter's shape: agent-side methods, one of which
    // would route a credential through the client (and must be skipped).
    result.authMethods = [
      { methodId: 'api-key', type: 'agent', name: 'API Key' },
      { methodId: 'chat-gpt', type: 'agent', name: 'ChatGPT' },
    ]
  }
  return result
}

let sessionId = `mock-${process.pid}`
let cancelled = false
let holding = false
let pendingPromptId = null
let permissionRequestId = null
let permissionRequestCount = 0
let daemonSpawned = false
/** True once the v1-prompt-error fixture failed its first prompt. */
let erroredPrompt = false
/** The session's permission-mode option state (mode modes). */
let modeOptions = null
let legacyModelId = 'sonnet'

/**
 * Builds the ZCode-bridge-shaped mode state (both wire representations)
 * for a session answer, around the given current mode value.
 */
function zcodeModeStateFor(current) {
  const vocabulary = ZCODE_MODE_SPEC.vocabulary ?? ZCODE_VOCABULARY
  zcodeModeState.modes = {
    currentModeId: current,
    availableModes: vocabulary.map((value) => ({ id: value, name: value })),
  }
  zcodeModeState.configOptions = ZCODE_MODE_SPEC.emptyConfigOptions
    ? []
    : [
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          currentValue: current,
          options: vocabulary.map((value) => ({ value, name: value })),
        },
      ]
  modeOptions = zcodeModeState.configOptions
}

function sessionNewResult() {
  if (mode === 'v1-models') {
    return { sessionId, models: {
      currentModelId: legacyModelId,
      availableModels: [
        { modelId: 'sonnet', name: 'Sonnet' },
        { modelId: 'opus', name: 'Opus' },
      ],
    } }
  }
  if (mode === 'v2-models') {
    modeOptions = [{
      configId: 'language-model', category: 'model', type: 'select',
      currentValue: 'sonnet',
      options: [{ groupId: 'models', name: 'Models', options: [
        { value: 'sonnet', name: 'Sonnet' }, { value: 'opus', name: 'Opus' },
      ] }],
    }, {
      configId: 'effort', category: 'thought_level', type: 'select', currentValue: 'medium',
      options: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }],
    }]
    return { sessionId, configOptions: modeOptions }
  }
  if (ZCODE_MODE_SPEC) {
    // The published ZCode bridge sends BOTH representations in session/new
    // (its own TUI reads the configOptions; v1 editors read the modes
    // state). The modesOnly variant sends just the v1 spec shape.
    zcodeModeStateFor(ZCODE_MODE_SPEC.initial)
    if (ZCODE_MODE_SPEC.modesOnly) {
      return { sessionId, modes: zcodeModeState.modes }
    }
    return { sessionId, modes: zcodeModeState.modes, configOptions: zcodeModeState.configOptions }
  }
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
  if (mode === 'v2-category-mode') {
    // The standardized v2 shape: category "mode" with an arbitrary configId
    // and grouped option values (the manual choice sits inside a group).
    modeOptions = [
      {
        configId: 'approval-policy',
        name: 'Approval policy',
        category: 'mode',
        type: 'select',
        currentValue: 'bypassPermissions',
        options: [
          {
            groupId: 'permission-modes',
            name: 'Permission modes',
            options: [
              { value: 'default', name: 'Manual', description: 'Always ask before making changes' },
              { value: 'auto', name: 'Auto', description: 'Agent handles permission decisions' },
            ],
          },
          { value: 'bypassPermissions', name: 'Bypass permissions' },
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
  if (mode === 'v1-models') {
    return { models: {
      currentModelId: legacyModelId,
      availableModels: [
        { modelId: 'sonnet', name: 'Sonnet' },
        { modelId: 'opus', name: 'Opus' },
      ],
    } }
  }
  if (ZCODE_MODE_SPEC && ZCODE_MODE_SPEC.resumeInitial !== undefined) {
    // The resume variants report an unconfirmed mode (blank here) instead
    // of the session's original one, so the switch-or-refuse rule runs on
    // the resume path exactly as it does on session/new.
    zcodeModeStateFor(ZCODE_MODE_SPEC.resumeInitial)
    return { modes: zcodeModeState.modes, configOptions: zcodeModeState.configOptions }
  }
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

/** The standard v2 permission request payload with real prompt context. */
function v2PermissionParams() {
  return {
    sessionId,
    title: 'Read crate-metadata.json',
    description: 'The agent wants to read the crate metadata file before answering.',
    subject: {
      type: 'tool_call',
      toolCall: { toolCallId: 'tp1', title: 'Read crate-metadata.json', kind: 'read' },
    },
    options: [
      { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'always', kind: 'allow_always', name: 'Always allow' },
      { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
    ],
  }
}

function requestPermission(params, fixedId) {
  permissionRequestCount += 1
  permissionRequestId = fixedId ?? `perm-${process.pid}-${permissionRequestCount}`
  send({
    jsonrpc: '2.0',
    id: permissionRequestId,
    method: 'session/request_permission',
    params,
  })
}

function handleClientResponse(message) {
  if (message.id !== permissionRequestId) {
    return
  }
  permissionRequestId = null
  if (message.error !== undefined) {
    // The client rejected the request outright (for example a session-id
    // mismatch): end the turn cancelled without an agent answer.
    finishAfterPermission(false)
    return
  }
  const outcome = message.result && message.result.outcome
  const selected = Boolean(
    outcome && outcome.outcome === 'selected' && outcome.optionId !== 'reject',
  )
  finishAfterPermission(selected)
}

function finishAfterPermission(selected) {
  if (mode === 'v1-request-permission') {
    if (selected) {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'lo' } })
    }
    reply(pendingPromptId, { stopReason: selected ? 'end_turn' : 'cancelled' })
    return
  }
  finishTurn(selected ? 'end_turn' : 'cancelled')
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
  if (mode === 'daemonize-root-term' && !daemonSpawned) {
    // The root itself traps SIGTERM too, and it never exits on stdin end:
    // both processes survive a graceful close, so only the retained
    // identities (the 2s follow-up or the process-exit sweep) can end them.
    spawnDaemonHelper(true)
    process.on('SIGTERM', () => undefined)
  }
  if (mode === 'daemonize-exit-on-close' && !daemonSpawned) {
    // The helper is spawned like every daemonize variant; the difference is
    // only in the session/close behavior below.
    spawnDaemonHelper(false)
  }
  if (mode === 'daemonize-crash' && !daemonSpawned) {
    // The helper daemonizes during the turn, then the ROOT crashes
    // unannounced mid-turn (no protocol close ever happens). The delay is
    // long enough for the client's periodic descendant watch to capture
    // the helper's identity while the root is still walkable; only that
    // captured identity can still reach the reparented helper afterwards.
    spawnDaemonHelper(false)
    setTimeout(() => process.exit(3), 2500)
  }
  if (mode === 'request-permission') {
    reply(message.id, { messageId: `msg-${message.id}` })
    update({ sessionUpdate: 'state_update', state: 'running' })
    requestPermission(v2PermissionParams())
    return
  }
  if (mode === 'permission-reconnect') {
    reply(message.id, { messageId: `msg-${message.id}` })
    update({ sessionUpdate: 'state_update', state: 'running' })
    // A FIXED wire request id, identical across reconnects (fresh
    // processes): only the RocKIT-generated UI token distinguishes the
    // first request from the re-asked one.
    requestPermission(v2PermissionParams(), 'perm-reconnect-fixed')
    if (text.includes('die-please')) {
      // The first connection dies while its request is still pending; the
      // client reconnects and the agent asks again under the same wire id.
      setTimeout(() => process.exit(7), 300)
    }
    return
  }
  if (mode === 'permission-overlap') {
    reply(message.id, { messageId: `msg-${message.id}` })
    update({ sessionUpdate: 'state_update', state: 'running' })
    // Request A is replaced by request B (same option ids) shortly after:
    // a click rendered from A's card must never answer B.
    requestPermission(v2PermissionParams())
    const firstRequestId = permissionRequestId
    setTimeout(() => {
      if (permissionRequestId === firstRequestId) {
        requestPermission(v2PermissionParams())
      }
    }, 250)
    return
  }
  if (mode === 'permission-wrong-session') {
    reply(message.id, { messageId: `msg-${message.id}` })
    update({ sessionUpdate: 'state_update', state: 'running' })
    requestPermission({ ...v2PermissionParams(), sessionId: 'wrong-session-27724' })
    return
  }
  if (mode === 'permission-cancel-request') {
    reply(message.id, { messageId: `msg-${message.id}` })
    update({ sessionUpdate: 'state_update', state: 'running' })
    requestPermission(v2PermissionParams())
    const withdrawnId = permissionRequestId
    setTimeout(() => {
      if (permissionRequestId !== withdrawnId) {
        return
      }
      // The agent withdraws its own request per the negotiated spec, then
      // ends the turn: the client must dismiss the card without answering.
      notify('$/cancel_request', { requestId: withdrawnId })
      permissionRequestId = null
      finishTurn('cancelled')
    }, 200)
    return
  }
  if (mode === 'v1-request-permission') {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hel' } })
    requestPermission({
      sessionId,
      toolCall: { toolCallId: 'tp1', title: 'Reading crate', kind: 'read' },
      options: v2PermissionParams().options,
    })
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
    if (mode === 'exit-during-turn' || (mode === 'exit-on-crash' && text.includes('crash-now'))) {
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
  if (mode === 'v1-prompt-error') {
    // The first prompt streams a partial chunk and then fails the
    // session/prompt request itself (the process stays alive): the retry
    // reuses the SAME connection, so distinct rows require the client to
    // finalize and reset the per-connection stream state on the failure.
    if (!erroredPrompt) {
      erroredPrompt = true
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } })
      replyError(message.id, -32603, 'the v1 turn failed')
      return
    }
    // The retry falls through to the normal v1 turn below.
  }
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
  if (
    mode === 'v1-exit-during-turn' ||
    (mode === 'v1-exit-on-crash' && text.includes('crash-now')) ||
    (mode === 'v1-no-sysprompt-crash' && text.includes('crash-now'))
  ) {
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
      if (mode === 'auth-error-init' && requested === 2) {
        // An initialize failure about credentials: the client must report
        // it with its sign-in instructions instead of treating it as a
        // version negotiation result.
        replyError(
          message.id,
          -32000,
          'Authentication required. Run `claude login` first.',
          { errorName: 'auth_required' },
        )
        return
      }
      if (mode === 'auth-error-init-v1' && requested === 2) {
        replyError(message.id, -32022, 'Unsupported protocol version')
        return
      }
      if (mode === 'auth-error-init-v1' && requested === 1) {
        // A genuine version down-negotiation whose v1 leg needs sign-in:
        // the combined failure must keep the sign-in instructions.
        replyError(
          message.id,
          -32000,
          'Authentication required. Run `claude login` first.',
          { errorName: 'auth_required' },
        )
        return
      }
      if (mode === 'auth-error-init-v1-structured' && requested === 2) {
        replyError(message.id, -32022, 'Unsupported protocol version')
        return
      }
      if (mode === 'auth-error-init-v1-structured' && requested === 1) {
        // The message text carries no credential wording at all: only the
        // structured data.errorName identifies the failure as
        // authentication, so the sign-in hint must be attached from the
        // structured signal, not from message guessing.
        replyError(
          message.id,
          -32000,
          'Please finish the onboarding on your own machine.',
          { errorName: 'auth_required' },
        )
        return
      }
      if (mode === 'reject-v2-internal' && requested === 2) {
        // An internal error is not a version negotiation result; the client
        // must report it instead of retrying with a v1 connection.
        replyError(message.id, -32603, 'internal error while initializing')
        return
      }
      if (SLOW_INIT_MODES.has(mode)) {
        setTimeout(() => reply(message.id, initializeResult()), SLOW_INIT_DELAY_MS)
        return
      }
      if (SLOW_INIT_REJECT_MODES.has(mode)) {
        // The delayed answer is an internal error, not a version rejection:
        // a stop that landed during the wait must own the outcome, and a
        // later send must see the real handshake failure.
        setTimeout(
          () => replyError(message.id, -32603, 'internal error while initializing'),
          SLOW_INIT_DELAY_MS,
        )
        return
      }
      if (mode === 'auth-methods-slow') {
        // Delayed negotiation: the client's sign-in (and any send queued
        // behind it) has to wait for the slow initialize answer.
        setTimeout(() => reply(message.id, initializeResult()), SLOW_AUTH_INIT_DELAY_MS)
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
      if (mode === 'auth-error-session-new') {
        replyError(
          message.id,
          -32000,
          'Authentication required. Run `opencode auth login` first.',
          { errorName: 'auth_required' },
        )
        return
      }
      if (message.params && typeof message.params.cwd === 'string') {
        sessionId = `mock-${process.pid}-${message.params.cwd.includes(' ') ? 'spaced' : 'plain'}`
      }
      reply(message.id, sessionNewResult())
      return
    case 'auth/login':
    case 'authenticate': {
      // The standard ACP sign-in request: `auth/login` on v2,
      // `authenticate` on v1.
      if (mode !== 'auth-methods' && mode !== 'auth-methods-slow' && mode !== 'v1-auth-methods') {
        replyError(message.id, -32601, 'Method not found')
        return
      }
      if (mode === 'auth-methods-slow') {
        setTimeout(() => reply(message.id, {}), SLOW_AUTH_LOGIN_DELAY_MS)
        return
      }
      reply(message.id, {})
      return
    }
    case 'session/set_config_option': {
      if (ZCODE_MODE_SPEC) {
        // The bridge's configOptions use `id` (not `configId`); the switch
        // updates the state and answers with the full option list so the
        // client can verify the new current value.
        if (ZCODE_MODE_SPEC.rejectSwitch) {
          replyError(message.id, -32603, 'mode switch rejected by policy')
          return
        }
        if (ZCODE_MODE_SPEC.unconfirmedSwitch) {
          // Answers success but carries no mode state: the client cannot
          // confirm the switch from the answer and must fail closed.
          reply(message.id, {})
          return
        }
        const option = modeOptions.find(
          (entry) => (entry.configId ?? entry.id) === message.params.configId,
        )
        if (!option) {
          replyError(message.id, -32602, 'Unknown config option')
          return
        }
        // The unexpected variant answers with a different (unverified)
        // mode still current instead of the requested one.
        option.currentValue = ZCODE_MODE_SPEC.unexpectedSwitchMode ?? message.params.value
        reply(message.id, { configOptions: modeOptions })
        return
      }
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
      if (mode === 'v2-models' && option.configId === 'language-model') {
        const effort = modeOptions.find((entry) => entry.configId === 'effort')
        if (effort) {
          effort.options = message.params.value === 'opus'
            ? [{ value: 'high', name: 'High' }, { value: 'max', name: 'Max' }]
            : [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }]
          effort.currentValue = message.params.value === 'opus' ? 'high' : 'medium'
        }
      }
      notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'config_option_update', configOptions: modeOptions },
      })
      reply(message.id, { configOptions: modeOptions })
      return
    }
    case 'session/set_mode': {
      if (ZCODE_MODE_SPEC) {
        // The bridge's spec-spelling handler (`session/set_mode` with
        // `modeId`); a successful switch updates both representations.
        if (ZCODE_MODE_SPEC.rejectSwitch) {
          replyError(message.id, -32603, 'mode switch rejected by policy')
          return
        }
        const next = message.params && message.params.modeId
        if (typeof next !== 'string' || !next) {
          replyError(message.id, -32602, 'setMode requires mode')
          return
        }
        if (zcodeModeState.modes) {
          zcodeModeState.modes.currentModeId = next
        }
        if (Array.isArray(modeOptions) && modeOptions[0]) {
          modeOptions[0].currentValue = next
        }
        reply(message.id, {})
        return
      }
      if (mode !== 'v1-yolo-mode' && mode !== 'v1-resume-yolo') {
        replyError(message.id, -32601, 'Method not found')
        return
      }
      reply(message.id, {})
      return
    }
    case 'session/set_model': {
      if (mode !== 'v1-models' || !['sonnet', 'opus'].includes(message.params?.modelId)) {
        replyError(message.id, -32602, 'Unknown model')
        return
      }
      legacyModelId = message.params.modelId
      notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'current_model_update', modelId: legacyModelId },
      })
      reply(message.id, {})
      return
    }
    case 'session/resume':
      if (message.params && message.params.sessionId === 'gone-session') {
        replyError(message.id, -32002, 'Session not found')
        return
      }
      if (
        mode === 'v1-no-sysprompt-crash' &&
        message.params &&
        message.params.sessionId !== sessionId
      ) {
        // A fresh process cannot resume a dead peer's session: the stored
        // session id belongs to the exited process, so the realistic
        // crash-reconnect shape falls back to session/new.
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
      if (mode === 'daemonize-exit-on-close') {
        // A self-terminating provider: it exits on the close request
        // without answering, so the client's bounded close timer — or the
        // rejected request — drives disposal with the root already gone.
        // The detached helper stays behind, reparented, reachable only
        // through the identity captured before this request.
        process.exit(0)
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
if (mode === 'daemonize-root-term') {
  // Keep the event loop alive after the parent's pipes close: this root
  // stands in for an agent that survives its launcher's death (it traps
  // SIGTERM), so only a signal must be able to end it — never a drained
  // event loop.
  setInterval(() => undefined, 1 << 30)
}

process.stdin.on('end', () => {
  // The root-trapping mode must survive its parent's death (a closed pipe):
  // the cleanup tests prove the exit hook's retained identities end it, not
  // an incidental EOF.
  if (mode !== 'daemonize-root-term') {
    process.exit(0)
  }
})
