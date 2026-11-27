// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import type {
  NativeAgentMessage,
  NativeAgentMcpServer,
} from '../common/native-agent-protocol'
import { JsonRpcChildProcess, JsonRpcMessage } from './json-rpc-child-process'
import {
  Adapter,
  appendActivity,
  appendMessage,
  formatRestoredConversationContext,
  hasRestorableConversation,
  prettyJson,
  ROCKIT_AGENT_CONTEXT_PROMPT,
  SessionRecord,
} from './native-agent-chat-model'

/**
 * Shared ACP client behind RocKIT's embedded agent chat.
 *
 * One client speaks both wire versions. Per the ACP version negotiation
 * guide, the client sends a v2 `initialize` first. A v1-only peer answers
 * with `protocolVersion: 1` (or rejects the request); the client then opens a
 * fresh connection with the v1 `initialize` payload so the peer receives the
 * v1 client metadata and capabilities. Every connection speaks exactly the
 * version it negotiated.
 *
 * Provider differences are reduced to `AcpAgentLaunchConfig`: how to launch
 * the process and what to call it in diagnostics. Message handling, session
 * setup, resume fallback, cancellation, and teardown stay shared.
 */

export type AcpWireVersion = 1 | 2

export interface AcpAgentLaunchConfig {
  /** Absolute path of the agent executable. */
  readonly command: string
  readonly args: readonly string[]
  /** Extra environment merged over the backend environment. */
  readonly env?: NodeJS.ProcessEnv
  /** Label used in user-facing diagnostics, e.g. `Codex ACP adapter`. */
  readonly label: string
}

/** How long to wait for the peer's `session/close` response before killing it. */
const ACP_CLOSE_TIMEOUT_MS = 2000
/** How long cancellation waits for the agent's acknowledgement. */
const ACP_CANCEL_ACK_TIMEOUT_MS = 5000
/** Fallback key for v1 message chunks that carry no `messageId`. */
const UNKEYED_MESSAGE_KEY = 'unkeyed'

const CLIENT_INFO = { name: 'rockit', title: 'RocKIT', version: '1.1.0' } as const

const V2_INITIALIZE_PARAMS = {
  protocolVersion: 2,
  capabilities: {},
  info: { ...CLIENT_INFO },
}

const V1_INITIALIZE_PARAMS = {
  protocolVersion: 1,
  clientCapabilities: {},
  clientInfo: { ...CLIENT_INFO },
}

/** An error whose text was already appended to the chat session. */
function recordedError(message: string): Error {
  const error = new Error(message)
  ;(error as Error & { alreadyRecorded?: boolean }).alreadyRecorded = true
  return error
}

export class AcpAgentAdapter implements Adapter {
  protected rpc: JsonRpcChildProcess | undefined
  protected wireVersion: AcpWireVersion | undefined
  protected agentCapabilities: Record<string, any> | undefined
  /** Set when the user closed the chat; never re-armed. */
  protected closed = false
  /** True while a connection is being negotiated or a session set up. */
  protected starting = false
  protected restoredContextPending: boolean
  protected readonly assistantMessages = new Map<string, NativeAgentMessage>()
  protected readonly toolMessages = new Map<string, NativeAgentMessage>()
  protected readonly toolStates = new Map<string, Record<string, unknown>>()
  protected pendingCancel: (() => void) | undefined
  protected turnActive = false
  /** Last runtime death message (launch failure or process exit). */
  protected runtimeFailure: string | undefined

  constructor(
    protected readonly launchConfig: AcpAgentLaunchConfig,
    protected readonly record: SessionRecord,
    protected readonly publish: () => void,
  ) {
    this.restoredContextPending = hasRestorableConversation(record.session.messages) && !record.providerSessionId
  }

  get negotiatedVersion(): AcpWireVersion | undefined {
    return this.wireVersion
  }

  async send(text: string): Promise<void> {
    await this.ensureStarted()
    const inputText = this.restoredContextPending
      ? formatRestoredConversationContext(this.record.session.messages.slice(0, -1), text)
      : text
    this.restoredContextPending = false
    this.turnActive = true
    try {
      const result = await this.rpc!.request('session/prompt', {
        sessionId: this.record.providerSessionId,
        prompt: [{ type: 'text', text: inputText }],
      })
      // ACP v1 answers `session/prompt` when the turn ends, carrying the
      // stop reason. ACP v2 answers once the user message is inserted and
      // reports completion through `state_update` notifications instead.
      if (this.wireVersion === 1) {
        this.completeTurn((result as { stopReason?: string } | undefined)?.stopReason)
      }
    } catch (error) {
      this.turnActive = false
      // A runtime death already recorded itself in the chat; do not duplicate.
      if (this.runtimeFailure) {
        throw recordedError(this.describeRuntimeFailure())
      }
      throw error
    }
  }

  async cancel(): Promise<void> {
    if (!this.rpc || !this.record.providerSessionId || !this.turnActive) {
      return
    }
    const completion = new Promise<void>((resolve) => {
      this.pendingCancel = resolve
      // Bounded wait: an agent that never acknowledges cancellation must not
      // block the chat indefinitely.
      const timer = setTimeout(resolve, ACP_CANCEL_ACK_TIMEOUT_MS)
      if (typeof timer.unref === 'function') {
        timer.unref()
      }
    })
    this.rpc.notify('session/cancel', { sessionId: this.record.providerSessionId })
    await completion
  }

  dispose(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    this.pendingCancel?.()
    this.pendingCancel = undefined
    this.turnActive = false
    for (const message of this.assistantMessages.values()) {
      message.streaming = false
    }
    this.teardown()
  }

  protected async ensureStarted(): Promise<void> {
    if (this.rpc) {
      return
    }
    this.assertOpen()
    this.starting = true
    try {
      let initialized: Record<string, any> | undefined
      let v2Failure: unknown
      try {
        initialized = await this.initializeConnection(V2_INITIALIZE_PARAMS)
      } catch (error) {
        // A v2 rejection is a negotiation result, not necessarily a launch
        // failure; retry below with the v1 request shape on a fresh
        // connection.
        v2Failure = error
      }
      if (!initialized || initialized.protocolVersion !== 2) {
        // The peer negotiated down to v1 (or rejected v2). Release this
        // connection and continue on a fresh one so the peer receives the
        // v1 client metadata and capabilities.
        this.assertOpen()
        this.releaseConnection()
        try {
          initialized = await this.initializeConnection(V1_INITIALIZE_PARAMS)
        } catch (v1Failure) {
          throw this.describeNegotiationFailure(v2Failure, v1Failure)
        }
      }
      const wireVersion: AcpWireVersion = initialized.protocolVersion === 2 ? 2 : 1
      this.wireVersion = wireVersion
      this.agentCapabilities =
        (wireVersion === 2 ? initialized.capabilities : initialized.agentCapabilities) ?? {}
      await this.setUpSession()
    } catch (error) {
      this.releaseConnection()
      throw error
    } finally {
      this.starting = false
    }
  }

  protected assertOpen(): void {
    if (this.closed) {
      throw new Error('The native agent chat session was closed.')
    }
  }

  /**
   * Launches the agent process, sends one `initialize` request, and returns
   * the negotiated initialization result. The connection is released when
   * the request fails.
   */
  protected async initializeConnection(
    initializeParams: Record<string, unknown>,
  ): Promise<Record<string, any>> {
    const rpc = this.launchRpc()
    try {
      const initialized = (await rpc.request('initialize', initializeParams)) as Record<string, any>
      if (!initialized || typeof initialized.protocolVersion !== 'number') {
        throw new Error('the initialize response carried no protocol version')
      }
      if (initialized.protocolVersion !== 1 && initialized.protocolVersion !== 2) {
        throw new Error(`the agent only supports ACP v${initialized.protocolVersion}`)
      }
      return initialized
    } catch (error) {
      this.releaseConnection()
      throw error
    }
  }

  protected launchRpc(): JsonRpcChildProcess {
    // Defensive: never orphan a live connection when launching a new one.
    if (this.rpc) {
      this.releaseConnection()
    }
    // A fresh connection re-arms runtime failure handling so a previous
    // crash cannot shadow errors from the new connection.
    this.runtimeFailure = undefined
    const env: NodeJS.ProcessEnv = { ...process.env, ...this.launchConfig.env }
    const rpc = new JsonRpcChildProcess(
      this.launchConfig.command,
      [...this.launchConfig.args],
      this.record.session.cwd,
      env,
    )
    this.rpc = rpc
    // Events are bound per connection: once a connection is released or
    // replaced, its late events (notably exit after teardown) are ignored.
    rpc.on('message', (message: JsonRpcMessage) => {
      if (this.rpc === rpc && !this.closed) {
        this.handleMessage(message)
      }
    })
    rpc.on('error', (error: Error) => {
      if (this.rpc === rpc && !this.closed) {
        this.handleRuntimeFailure(error.message)
      }
    })
    rpc.on('exit', ({ code, signal }: { code: number | null; signal: string | null }) => {
      if (this.rpc === rpc && !this.closed) {
        this.handleRuntimeFailure(
          `The ${this.launchConfig.label} exited (code=${code ?? 'null'}, signal=${signal ?? 'null'}).`,
        )
      }
    })
    rpc.on('stderr', (line: string) => {
      if (line.trim()) {
        appendActivity(this.record.session, `${this.launchConfig.label} output`, 'stderr', line.trim())
        this.publish()
      }
    })
    return rpc
  }

  /** Session capabilities of the negotiated wire version. */
  protected get sessionCapabilities(): Record<string, any> | undefined {
    if (this.wireVersion === 2) {
      return this.agentCapabilities?.session
    }
    return this.agentCapabilities?.sessionCapabilities
  }

  protected async setUpSession(): Promise<void> {
    const capabilities = this.sessionCapabilities
    if (this.wireVersion === 2 && !capabilities) {
      throw new Error(`The ${this.launchConfig.label} does not support ACP v2 sessions.`)
    }
    const mcpServer = this.record.mcpServer
    if (mcpServer && this.wireVersion === 2 && !capabilities?.mcp?.stdio) {
      throw new Error(`The ${this.launchConfig.label} does not support stdio MCP servers.`)
    }
    // v1 makes stdio the mandatory MCP baseline, so no capability check is needed.
    const setup: Record<string, unknown> = {
      cwd: this.record.session.cwd,
      mcpServers: mcpServer ? [this.mcpServerParams(mcpServer)] : [],
    }
    if (capabilities?.systemPrompt) {
      setup.systemPrompt = {
        mode: 'append',
        content: [{ type: 'text', text: ROCKIT_AGENT_CONTEXT_PROMPT }],
      }
    }
    const rpc = this.rpc!
    // v2 requires `session/resume`; v1 gates it behind `sessionCapabilities.resume`.
    const resumeSupported = this.wireVersion === 2 || Boolean(capabilities?.resume)
    if (this.record.providerSessionId && resumeSupported) {
      try {
        await rpc.request('session/resume', {
          ...setup,
          sessionId: this.record.providerSessionId,
        })
        return
      } catch (error) {
        if (!String(error).includes('-32002')) {
          throw error
        }
        this.restoredContextPending = hasRestorableConversation(this.record.session.messages)
      }
    } else if (this.record.providerSessionId && !resumeSupported) {
      // The agent cannot resume; restore the stored transcript with the next prompt.
      this.restoredContextPending = hasRestorableConversation(this.record.session.messages)
    }
    const started = (await rpc.request('session/new', setup)) as { sessionId?: string } | undefined
    if (typeof started?.sessionId !== 'string') {
      throw new Error(`The ${this.launchConfig.label} did not return a session ID.`)
    }
    this.record.providerSessionId = started.sessionId
    this.publish()
  }

  protected mcpServerParams(mcpServer: NativeAgentMcpServer): Record<string, unknown> {
    const params: Record<string, unknown> = {
      name: mcpServer.name,
      command: mcpServer.command,
      args: mcpServer.args,
      env: Object.entries(mcpServer.env).map(([name, value]) => ({ name, value })),
    }
    if (this.wireVersion === 2) {
      // v2 requires the transport discriminator; v1 stdio servers have none.
      params.type = 'stdio'
    }
    return params
  }

  protected handleMessage(message: JsonRpcMessage): void {
    if (message.id !== undefined && message.method) {
      if (message.method === 'session/request_permission') {
        // RocKIT never silently approves agent permission requests; pending
        // requests are declined so the agent reports them as cancelled.
        this.rpc?.respond(message.id, { outcome: { outcome: 'cancelled' } })
      } else {
        this.rpc?.respondError(message.id, -32601, `Unsupported client method: ${message.method}`)
      }
      return
    }
    if (message.method !== 'session/update') {
      return
    }
    const params = (message.params ?? {}) as { sessionId?: string; update?: Record<string, any> }
    if (params.sessionId !== this.record.providerSessionId) {
      return
    }
    const update = params.update ?? {}
    const kind = update.sessionUpdate
    if (kind === 'agent_message_chunk' || kind === 'agent_message') {
      const messageId = this.messageKey(update)
      if (!messageId) return
      let assistant = this.assistantMessages.get(messageId)
      if (!assistant) {
        assistant = appendMessage(this.record.session, 'assistant', '', true)
        this.assistantMessages.set(messageId, assistant)
      }
      if (kind === 'agent_message_chunk') {
        assistant.text += this.contentText(update.content)
      } else if (update.content !== undefined) {
        // Whole-message upsert: a concrete array replaces streamed content.
        assistant.text = this.contentText(update.content)
      }
      this.publish()
      return
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const toolCallId = String(update.toolCallId ?? '')
      if (!toolCallId) return
      const state = { ...(this.toolStates.get(toolCallId) ?? {}) }
      for (const [key, value] of Object.entries(update)) {
        if (value === null) {
          delete state[key]
        } else {
          state[key] = value
        }
      }
      this.toolStates.set(toolCallId, state)
      const details = { ...state, toolUseId: toolCallId, toolName: state.name }
      const title = String(state.title ?? state.name ?? 'tool')
      let activity = this.toolMessages.get(toolCallId)
      if (!activity) {
        activity = appendActivity(this.record.session, `Tool: ${title}`, 'Tool call', details)
        this.toolMessages.set(toolCallId, activity)
      } else {
        activity.text = `Tool: ${title}`
        activity.details = [{ title: 'Tool call', text: prettyJson(details), language: 'json' }]
      }
      this.publish()
      return
    }
    if (kind === 'state_update' && update.state === 'idle' && this.turnActive) {
      // v2 reports turn completion through foreground state updates.
      this.completeTurn(
        update.stopReason,
        update.stopReason === 'error'
          ? String(update.error?.message ?? `The ${this.launchConfig.label} turn failed.`)
          : undefined,
      )
      return
    }
    if (kind === 'notice' && update.severity === 'error') {
      appendMessage(
        this.record.session,
        'error',
        String(update.description ?? update.title ?? `${this.launchConfig.label} error`),
      )
      this.publish()
    }
  }

  /** v2 requires `messageId` on chunks; v1 leaves it optional. */
  protected messageKey(update: Record<string, any>): string | undefined {
    if (update.messageId === undefined || update.messageId === null) {
      return this.wireVersion === 1 ? UNKEYED_MESSAGE_KEY : undefined
    }
    const key = String(update.messageId)
    return key || undefined
  }

  protected contentText(content: unknown): string {
    if (Array.isArray(content)) {
      return content.map((block) => this.contentText(block)).join('')
    }
    if (content && typeof content === 'object' && (content as { type?: string }).type === 'text') {
      return String((content as { text?: string }).text ?? '')
    }
    return ''
  }

  /**
   * Normalized turn completion for both wire versions: finalize streaming
   * messages, apply the stop reason, and release a waiting cancellation.
   */
  protected completeTurn(stopReason: string | undefined, errorMessage?: string): void {
    if (!this.turnActive) {
      return
    }
    this.turnActive = false
    for (const assistant of this.assistantMessages.values()) {
      assistant.streaming = false
    }
    this.assistantMessages.clear()
    if (errorMessage !== undefined) {
      this.record.session.lastError = errorMessage
      appendMessage(this.record.session, 'error', errorMessage)
      this.record.session.status = 'error'
    } else {
      if (stopReason === 'refusal' || stopReason === 'max_tokens' || stopReason === 'max_turn_requests') {
        appendMessage(this.record.session, 'error', `The agent stopped early (${stopReason}).`)
      }
      this.record.session.status = 'ready'
    }
    this.pendingCancel?.()
    this.pendingCancel = undefined
    this.publish()
  }

  protected handleRuntimeFailure(message: string): void {
    this.runtimeFailure = message
    this.turnActive = false
    this.pendingCancel?.()
    this.pendingCancel = undefined
    for (const assistant of this.assistantMessages.values()) {
      assistant.streaming = false
    }
    this.releaseConnection()
    if (this.starting) {
      // Startup failures are reported once through the negotiation error.
      return
    }
    this.record.session.status = 'error'
    this.record.session.lastError = message
    appendMessage(this.record.session, 'error', message)
    this.publish()
  }

  protected describeRuntimeFailure(): string {
    return this.runtimeFailure ?? `The ${this.launchConfig.label} failed.`
  }

  /** True when the negotiated version supports the protocol close operation. */
  protected get closeSupported(): boolean {
    if (this.wireVersion === 2) {
      // `session/close` is part of the v2 session baseline.
      return Boolean(this.agentCapabilities?.session)
    }
    return Boolean(this.agentCapabilities?.sessionCapabilities?.close)
  }

  /**
   * Explicit teardown: ask the agent to close the session where the
   * negotiated version supports it, then bound the process cleanup so a
   * hung agent still exits. Chat close and backend shutdown share this path.
   */
  protected teardown(): void {
    const rpc = this.rpc
    this.rpc = undefined
    if (!rpc) {
      return
    }
    const sessionId = this.record.providerSessionId
    if (!this.closeSupported || !sessionId) {
      rpc.dispose()
      return
    }
    const cleanupTimer = setTimeout(() => rpc.dispose(), ACP_CLOSE_TIMEOUT_MS)
    if (typeof cleanupTimer.unref === 'function') {
      cleanupTimer.unref()
    }
    rpc.request('session/close', { sessionId })
      .catch(() => undefined)
      .then(() => {
        clearTimeout(cleanupTimer)
        rpc.dispose()
      })
  }

  protected releaseConnection(): void {
    const rpc = this.rpc
    this.rpc = undefined
    rpc?.dispose()
  }

  protected describeNegotiationFailure(v2Failure: unknown, v1Failure: unknown): Error {
    if (this.runtimeFailure) {
      return new Error(`The ${this.launchConfig.label} failed to start: ${this.runtimeFailure}`)
    }
    const describe = (error: unknown): string =>
      error instanceof Error ? error.message : String(error)
    const parts: string[] = []
    if (v2Failure) {
      parts.push(`v2 attempt: ${describe(v2Failure)}`)
    }
    parts.push(`v1 attempt: ${describe(v1Failure)}`)
    return new Error(
      `The ${this.launchConfig.label} could not negotiate ACP v1 or v2 (${parts.join('; ')}).`,
    )
  }
}
