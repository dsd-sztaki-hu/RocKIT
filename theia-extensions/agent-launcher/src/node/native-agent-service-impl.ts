// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { Emitter } from '@theia/core/lib/common/event'
import { injectable } from '@theia/core/shared/inversify'
import type {
  Options as ClaudeQueryOptions,
  Query as ClaudeQuery,
  SDKMessage,
  SDKUserMessage,
  SettingSource,
} from '@anthropic-ai/claude-agent-sdk'
import {
  NativeAgentClient,
  NativeChatSessionIndex,
  NativeAgentMessage,
  NativeAgentProvider,
  NativeAgentProviderStatus,
  NativeAgentServer,
  NativeAgentSession,
  NativeAgentSessionEvent,
  NATIVE_AGENT_PROVIDER_LABELS,
  NativePromptHistoryEntry,
  SendNativeAgentMessageInput,
  StartNativeAgentSessionInput,
  isNativeAgentProvider,
} from '../common/native-agent-protocol'
import {
  Adapter,
  appendActivity,
  appendMessage,
  appendToMessage,
  formatRestoredConversationContext,
  hasRestorableConversation,
  id,
  nowIso,
  prettyJson,
  ROCKIT_AGENT_CONTEXT_PROMPT,
  SessionRecord,
} from './native-agent-chat-model'
import { AcpAgentAdapter, AcpAgentLaunchConfig } from './acp-agent-adapter'
import {
  DetectedAcpProviderLaunch,
  detectAcpProviderLaunch,
  detectAcpProviderStatuses,
  getAcpProviderDescriptor,
  liveDetectionContext,
} from './acp-provider-registry'

type StoredNativeChatSession = NativeChatSessionIndex & {
  messages: NativeAgentMessage[]
  lastError?: string
  providerSessionId?: string
}

function findExecutable(candidates: string[]): string | undefined {
  const pathValue = process.env.PATH ?? ''
  const dirs = [
    ...pathValue.split(path.delimiter),
    process.env.HOME ? path.join(process.env.HOME, '.volta/bin') : '',
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ].filter(Boolean)
  const extensions =
    process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const dir of dirs) {
    for (const candidate of candidates) {
      for (const ext of extensions) {
        const full = path.join(dir, candidate + ext)
        try {
          require('fs').accessSync(full)
          return full
        } catch {}
      }
    }
  }
  return undefined
}

type ClaudeAgentSdkModule = typeof import('@anthropic-ai/claude-agent-sdk')

const importClaudeAgentSdk = new Function(
  'specifier',
  'return import(specifier)',
) as (specifier: string) => Promise<ClaudeAgentSdkModule>

class AsyncMessageQueue<T> implements AsyncIterable<T> {
  protected readonly values: T[] = []
  protected readonly waiters: Array<(result: IteratorResult<T>) => void> = []
  protected closed = false

  push(value: T): void {
    if (this.closed) {
      throw new Error('Cannot send to a closed Claude session.')
    }
    const waiter = this.waiters.shift()
    if (waiter) {
      waiter({ done: false, value })
      return
    }
    this.values.push(value)
  }

  close(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    for (const waiter of this.waiters.splice(0)) {
      waiter({ done: true, value: undefined as any })
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => this.next(),
    }
  }

  protected next(): Promise<IteratorResult<T>> {
    const value = this.values.shift()
    if (value !== undefined) {
      return Promise.resolve({ done: false, value })
    }
    if (this.closed) {
      return Promise.resolve({ done: true, value: undefined as any })
    }
    return new Promise((resolve) => this.waiters.push(resolve))
  }
}

/**
 * Codex embedded chat on the shared ACP client. Process launch details are
 * provider configuration; all ACP message handling lives in
 * {@link AcpAgentAdapter}. The adapter package includes the matching Codex
 * runtime, so Electron is used as Node in packaged builds and no system Node
 * installation is needed.
 */
export class CodexAcpAdapter extends AcpAgentAdapter {
  constructor(record: SessionRecord, publish: () => void) {
    super(codexAcpLaunchConfig(), record, publish)
  }
}

export function codexAcpLaunchConfig(): AcpAgentLaunchConfig {
  const entryPoint = require.resolve('@agentclientprotocol/codex-acp/dist/index.js')
  const env: NodeJS.ProcessEnv = {
    INITIAL_AGENT_MODE: 'agent-full-access',
  }
  if (process.versions.electron) {
    env.ELECTRON_RUN_AS_NODE = '1'
  }
  return {
    command: process.execPath,
    args: [entryPoint],
    env,
    label: 'Codex ACP adapter',
  }
}

class ClaudeNativeAdapter implements Adapter {
  protected queryRuntime: ClaudeQuery | undefined
  protected promptQueue: AsyncMessageQueue<SDKUserMessage> | undefined
  protected streamPromise: Promise<void> | undefined
  protected activeAssistant: NativeAgentMessage | undefined
  protected cancelling = false
  protected stopped = false
  protected readonly seenActivityKeys = new Set<string>()
  protected restoredContextPending: boolean

  constructor(
    protected readonly record: SessionRecord,
    protected readonly publish: () => void,
  ) {
    this.restoredContextPending = hasRestorableConversation(record.session.messages)
  }

  async send(text: string): Promise<void> {
    await this.ensureStarted()
    this.cancelling = false
    if (this.activeAssistant?.streaming) {
      throw new Error('Claude is still working on the previous message.')
    }
    const inputText = this.consumeRestoredContext(text)
    this.activeAssistant = appendMessage(this.record.session, 'assistant', '', true)
    this.publish()
    this.promptQueue!.push(this.createUserMessage(inputText))
  }

  protected consumeRestoredContext(text: string): string {
    if (!this.restoredContextPending) {
      return text
    }
    this.restoredContextPending = false
    return formatRestoredConversationContext(this.record.session.messages.slice(0, -1), text)
  }

  async cancel(): Promise<boolean> {
    this.cancelling = true
    await this.queryRuntime?.interrupt().catch(() => undefined)
    if (this.activeAssistant) {
      this.activeAssistant.streaming = false
      this.activeAssistant = undefined
    }
    return true
  }

  dispose(): void {
    this.stopped = true
    this.promptQueue?.close()
    this.queryRuntime?.close()
    this.promptQueue = undefined
    this.queryRuntime = undefined
    this.cancelling = false
    if (this.activeAssistant) {
      this.activeAssistant.streaming = false
      this.activeAssistant = undefined
    }
  }

  protected async ensureStarted(): Promise<void> {
    if (this.queryRuntime) {
      return
    }
    this.stopped = false
    const sdk = await importClaudeAgentSdk('@anthropic-ai/claude-agent-sdk')
    const promptQueue = new AsyncMessageQueue<SDKUserMessage>()
    const executable = findExecutable(['claude'])
    const settingSources: SettingSource[] = ['user', 'project', 'local']
    const options: ClaudeQueryOptions = {
      cwd: this.record.session.cwd,
      additionalDirectories: [this.record.session.cwd],
      env: {
        ...process.env,
        CLAUDE_AGENT_SDK_CLIENT_APP: 'rockit/0.0.0',
      },
      settingSources,
      systemPrompt: {
        type: 'preset',
        preset: 'claude_code',
        append: ROCKIT_AGENT_CONTEXT_PROMPT,
      },
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      includePartialMessages: true,
      ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
      stderr: (data: string) => {
        const text = data.trim()
        if (text) {
          appendActivity(this.record.session, 'Claude runtime output', 'stderr', text)
          this.publish()
        }
      },
    }
    this.promptQueue = promptQueue
    this.queryRuntime = sdk.query({ prompt: promptQueue, options })
    this.streamPromise = this.readStream(this.queryRuntime).catch((error) => {
      if (this.stopped) {
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      if (this.activeAssistant) {
        this.activeAssistant.streaming = false
        this.activeAssistant = undefined
      }
      this.record.session.status = 'error'
      this.record.session.lastError = message
      appendMessage(this.record.session, 'error', message)
      this.publish()
    })
  }

  protected async readStream(queryRuntime: ClaudeQuery): Promise<void> {
    for await (const event of queryRuntime) {
      this.handleClaudeEvent(event)
    }
    if (!this.stopped) {
      this.queryRuntime = undefined
      this.promptQueue = undefined
      if (this.activeAssistant?.streaming) {
        this.activeAssistant.streaming = false
        this.activeAssistant = undefined
      }
      if (this.record.session.status === 'running') {
        this.record.session.status = 'error'
        const message = 'Claude SDK session ended unexpectedly.'
        this.record.session.lastError = message
        appendMessage(this.record.session, 'error', message)
      }
      this.publish()
    }
  }

  protected createUserMessage(text: string): SDKUserMessage {
    return {
      type: 'user',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: text,
      },
    } as SDKUserMessage
  }

  protected handleClaudeEvent(event: SDKMessage): void {
    const rawEvent = event as any
    this.appendClaudeActivities(rawEvent)
    const delta = this.extractClaudeText(rawEvent)
    if (delta && this.activeAssistant) {
      appendToMessage(this.activeAssistant, delta)
      this.publish()
    }
    if (rawEvent?.type === 'result') {
      this.completeActiveTurn(rawEvent)
    }
  }

  protected appendClaudeActivities(event: any): void {
    const content = event?.message?.content ?? event?.content
    if (event?.type === 'system' && event?.subtype === 'init') {
      this.appendDistinctActivity('claude:init', 'Claude session initialized', 'Session details', this.summarizeClaudeInit(event))
      return
    }
    if (event?.type === 'result') {
      const usage = event.usage ?? event.total_cost_usd ?? event.duration_ms
      if (usage) {
        this.appendDistinctActivity('claude:result', 'Claude run summary', 'Run details', event)
      }
      return
    }
    if (!Array.isArray(content)) {
      return
    }
    for (const item of content) {
      if (item?.type === 'tool_use') {
        const toolName = item.name ?? 'tool'
        this.appendDistinctActivity(
          `claude:tool_use:${item.id ?? toolName}:${prettyJson(item.input).slice(0, 120)}`,
          `Tool: ${toolName}`,
          'Tool input',
          {
            toolName,
            toolUseId: item.id,
            input: item.input ?? null,
          },
        )
      }
      if (item?.type === 'tool_result') {
        this.appendDistinctActivity(
          `claude:tool_result:${item.tool_use_id ?? prettyJson(item).slice(0, 120)}`,
          `Tool result${item.is_error ? ' failed' : ''}`,
          'Tool output',
          {
            toolUseId: item.tool_use_id,
            isError: Boolean(item.is_error),
            content: item.content ?? null,
          },
        )
      }
    }
  }

  protected summarizeClaudeInit(event: any): unknown {
    return {
      session_id: event.session_id,
      claude_code_version: event.claude_code_version,
      cwd: event.cwd,
      model: event.model,
      permissionMode: event.permissionMode,
      tools: event.tools,
      mcp_servers: event.mcp_servers,
      slash_commands: event.slash_commands,
      output_style: event.output_style,
      skills: event.skills,
      plugins: Array.isArray(event.plugins)
        ? event.plugins.map((plugin: any) => ({
            name: plugin?.name,
            path: plugin?.path,
          }))
        : undefined,
    }
  }

  protected appendDistinctActivity(
    key: string,
    title: string,
    detailTitle: string,
    detail: unknown,
  ): void {
    if (this.seenActivityKeys.has(key)) {
      return
    }
    this.seenActivityKeys.add(key)
    appendActivity(this.record.session, title, detailTitle, detail)
    this.publish()
  }

  protected extractClaudeText(event: any): string {
    if (event?.type === 'stream_event') {
      const streamEvent = event.event
      if (streamEvent?.type === 'content_block_delta') {
        const delta = streamEvent.delta
        if (typeof delta?.text === 'string') {
          return delta.text
        }
        if (typeof delta?.thinking === 'string') {
          return delta.thinking
        }
      }
      return ''
    }
    if (
      event?.type === 'result' &&
      this.activeAssistant &&
      !this.activeAssistant.text.trim() &&
      typeof event?.result === 'string'
    ) {
      return event.result
    }
    return ''
  }

  protected completeActiveTurn(event: any): void {
    if (this.activeAssistant) {
      this.activeAssistant.streaming = false
      this.activeAssistant = undefined
    }
    if (this.cancelling) {
      this.cancelling = false
      this.record.session.status = 'ready'
      this.publish()
      return
    }
    const failed = event.subtype !== 'success' || event.is_error === true
    this.record.session.status = failed ? 'error' : 'ready'
    if (failed) {
      const error = event.error ?? event.result ?? 'Claude turn failed.'
      this.record.session.lastError = String(error)
      appendMessage(this.record.session, 'error', String(error))
    }
    this.publish()
  }
}

@injectable()
export class NativeAgentServiceImpl implements NativeAgentServer {
  protected readonly onDidChangeSessionEmitter = new Emitter<NativeAgentSessionEvent>()
  readonly onDidChangeSession = this.onDidChangeSessionEmitter.event
  protected readonly sessions = new Map<string, SessionRecord>()
  protected client: NativeAgentClient | undefined
  protected readonly historyRoot = path.join(os.homedir(), '.rockit', 'native-chat-history')
  protected readonly sessionsRoot = path.join(this.historyRoot, 'sessions')
  protected readonly promptHistoryPath = path.join(this.historyRoot, 'prompt-history.json')

  setClient(client: NativeAgentClient | undefined): void {
    this.client = client
  }

  async listAcpProviders(): Promise<NativeAgentProviderStatus[]> {
    return detectAcpProviderStatuses(this.detectionContext())
  }

  async refreshAcpProviders(): Promise<NativeAgentProviderStatus[]> {
    // Detection is a pure scan of the local machine; a fresh run is the
    // refresh, so installing or removing an agent changes availability.
    return detectAcpProviderStatuses(this.detectionContext())
  }

  protected detectionContext() {
    return liveDetectionContext()
  }

  /**
   * Backend shutdown hook: tear down every live agent process when the
   * application quits, so detached agent processes and their children do not
   * outlive RocKIT. Registered as a `BackendApplicationContribution`.
   *
   * This hook runs synchronously in Theia, and unref'd cleanup timers cannot
   * keep the event loop alive after it returns, so it hard-kills the owned
   * process trees synchronously instead of waiting for protocol close. The
   * transport's process-exit hook performs the same kill for exit paths that
   * bypass this contribution.
   */
  onStop(): void {
    this.disposeAllSessions()
  }

  protected disposeAllSessions(): void {
    for (const record of this.sessions.values()) {
      try {
        if (record.adapter?.disposeForShutdown) {
          record.adapter.disposeForShutdown()
        } else {
          record.adapter?.dispose()
        }
      } catch {}
    }
    this.sessions.clear()
  }

  async startSession(input: StartNativeAgentSessionInput): Promise<NativeAgentSession> {
    const stored = input.resumeSessionId ? this.readStoredSession(input.resumeSessionId) : undefined
    const session: NativeAgentSession = stored
      ? {
          id: stored.id,
          provider: stored.provider,
          cwd: stored.cwd,
          status: 'ready',
          createdAt: stored.createdAt,
          updatedAt: nowIso(),
          messages: stored.messages ?? [],
          lastError: stored.lastError,
        }
      : {
          id: id('session'),
          provider: input.provider,
          cwd: input.cwd,
          status: 'ready',
          createdAt: nowIso(),
          updatedAt: nowIso(),
          messages: [],
        }
    const record: SessionRecord = {
      session,
      title: stored?.title,
      providerSessionId: stored?.providerSessionId,
      mcpServer: input.mcpServer,
    }
    record.adapter = this.createAdapter(input.provider, record)
    this.sessions.set(session.id, record)
    if (!stored) {
      appendMessage(
        session,
        'system',
        `Native ${NATIVE_AGENT_PROVIDER_LABELS[input.provider]} chat started for ${input.cwd}.`,
      )
    }
    this.publish(record)
    return session
  }

  async getSession(sessionId: string): Promise<NativeAgentSession | undefined> {
    const session = this.sessions.get(sessionId)?.session
    return session ? this.clone(session) : undefined
  }

  async listChatSessions(input?: { cwd?: string; provider?: NativeAgentProvider }): Promise<NativeChatSessionIndex[]> {
    const sessions = this.readSessionIndex()
      .filter((entry) => !input?.cwd || entry.cwd === input.cwd)
      .filter((entry) => !input?.provider || entry.provider === input.provider)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    return this.clone(sessions)
  }

  async deleteChatSession(sessionId: string): Promise<void> {
    const record = this.sessions.get(sessionId)
    record?.adapter?.dispose()
    this.sessions.delete(sessionId)
    const index = this.readSessionIndex().filter((entry) => entry.id !== sessionId)
    this.writeSessionIndex(index)
    try {
      fs.rmSync(this.sessionPath(sessionId), { force: true })
    } catch {}
  }

  async clearChatSessions(input?: { cwd?: string; provider?: NativeAgentProvider }): Promise<number> {
    const index = this.readSessionIndex()
    const deleting = index.filter((entry) => this.matchesSessionFilter(entry, input))
    if (!deleting.length) {
      return 0
    }
    const deletingIds = new Set(deleting.map((entry) => entry.id))
    for (const sessionId of deletingIds) {
      const record = this.sessions.get(sessionId)
      record?.adapter?.dispose()
      this.sessions.delete(sessionId)
      try {
        fs.rmSync(this.sessionPath(sessionId), { force: true })
      } catch {}
    }
    this.writeSessionIndex(index.filter((entry) => !deletingIds.has(entry.id)))
    return deletingIds.size
  }

  async renameChatSession(
    sessionId: string,
    title: string,
  ): Promise<NativeChatSessionIndex | undefined> {
    const trimmed = title.trim()
    if (!trimmed) {
      return undefined
    }
    const stored = this.readStoredSession(sessionId)
    if (!stored) {
      return undefined
    }
    stored.title = trimmed
    this.writeStoredSession(stored)
    const live = this.sessions.get(sessionId)
    if (live) {
      live.title = trimmed
      this.persistSession(live)
    }
    return this.clone(this.toSessionIndex(stored))
  }

  async listPromptHistory(input: {
    cwd: string
    provider: NativeAgentProvider
    query?: string
    limit?: number
  }): Promise<NativePromptHistoryEntry[]> {
    const query = input.query?.trim().toLowerCase() ?? ''
    const limit = Math.max(1, Math.min(Number(input.limit ?? 100), 500))
    const entries = this.readPromptHistory()
      .filter((entry) => entry.cwd === input.cwd && entry.provider === input.provider)
      .filter((entry) => !query || entry.text.toLowerCase().includes(query))
      .sort((a, b) => b.sentAt.localeCompare(a.sentAt))
      .slice(0, limit)
    return this.clone(entries)
  }

  async sendMessage(input: SendNativeAgentMessageInput): Promise<NativeAgentSession> {
    const record = this.requireSession(input.sessionId)
    if (record.session.status === 'running') {
      throw new Error('The native agent is still working on the previous message.')
    }
    appendMessage(record.session, 'user', input.text)
    this.recordPrompt(record.session.provider, record.session.cwd, input.text)
    record.session.status = 'running'
    this.publish(record)
    try {
      await record.adapter!.send(this.formatUserInput(input))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // Adapter runtime failures already recorded themselves in the chat.
      const alreadyRecorded = (error as { alreadyRecorded?: boolean } | undefined)?.alreadyRecorded === true
      if (!alreadyRecorded) {
        appendMessage(record.session, 'error', message)
      }
      record.session.lastError = message
      record.session.status = 'error'
      this.publish(record)
    }
    return this.clone(record.session)
  }

  async cancel(sessionId: string): Promise<NativeAgentSession | undefined> {
    const record = this.sessions.get(sessionId)
    if (!record) {
      return undefined
    }
    const turnEnded = await record.adapter?.cancel()
    if (turnEnded === false) {
      // The peer acknowledged neither completion nor cancellation within the
      // bounded wait; it is still working, so keep the session running
      // instead of letting a new prompt stack onto the active turn.
      return this.clone(record.session)
    }
    if (record.session.status === 'running') {
      record.session.status = 'ready'
      this.publish(record)
    }
    return this.clone(record.session)
  }

  async closeSession(sessionId: string): Promise<void> {
    const record = this.sessions.get(sessionId)
    record?.adapter?.dispose()
    this.sessions.delete(sessionId)
  }

  protected ensureHistoryDirs(): void {
    fs.mkdirSync(this.sessionsRoot, { recursive: true })
  }

  protected indexPath(): string {
    return path.join(this.historyRoot, 'sessions-index.json')
  }

  protected sessionPath(sessionId: string): string {
    return path.join(this.sessionsRoot, `${sessionId}.json`)
  }

  protected readSessionIndex(): NativeChatSessionIndex[] {
    try {
      const raw = fs.readFileSync(this.indexPath(), 'utf8')
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed.filter(this.isSessionIndex) : []
    } catch {
      return []
    }
  }

  protected writeSessionIndex(index: NativeChatSessionIndex[]): void {
    this.ensureHistoryDirs()
    fs.writeFileSync(this.indexPath(), `${JSON.stringify(index, null, 2)}\n`, 'utf8')
  }

  protected readStoredSession(sessionId: string): StoredNativeChatSession | undefined {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.sessionPath(sessionId), 'utf8'))
      const record = parsed as Record<string, unknown>
      if (!this.isSessionIndex(parsed) || !Array.isArray(record.messages)) {
        return undefined
      }
      return parsed as StoredNativeChatSession
    } catch {
      return undefined
    }
  }

  protected writeStoredSession(stored: StoredNativeChatSession): void {
    this.ensureHistoryDirs()
    fs.writeFileSync(this.sessionPath(stored.id), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
    const next = this.readSessionIndex().filter((entry) => entry.id !== stored.id)
    next.push(this.toSessionIndex(stored))
    this.writeSessionIndex(next.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)))
  }

  protected persistSession(record: SessionRecord): void {
    const stored = this.toStoredSession(record)
    this.writeStoredSession(stored)
  }

  protected toStoredSession(record: SessionRecord): StoredNativeChatSession {
    const index = this.toSessionIndex({
      id: record.session.id,
      provider: record.session.provider,
      cwd: record.session.cwd,
      createdAt: record.session.createdAt,
      updatedAt: record.session.updatedAt,
      title: record.title ?? this.deriveSessionTitle(record.session),
      preview: this.deriveSessionPreview(record.session),
      messageCount: record.session.messages.length,
    })
    return {
      ...index,
      messages: record.session.messages,
      lastError: record.session.lastError,
      providerSessionId: record.providerSessionId,
    }
  }

  protected toSessionIndex(value: {
    id: string
    provider: NativeAgentProvider
    cwd: string
    title: string
    preview: string
    createdAt: string
    updatedAt: string
    messageCount: number
  }): NativeChatSessionIndex {
    return {
      id: value.id,
      provider: value.provider,
      cwd: value.cwd,
      title: value.title,
      preview: value.preview,
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
      messageCount: value.messageCount,
    }
  }

  protected matchesSessionFilter(
    entry: NativeChatSessionIndex,
    input?: { cwd?: string; provider?: NativeAgentProvider },
  ): boolean {
    return (!input?.cwd || entry.cwd === input.cwd) && (!input?.provider || entry.provider === input.provider)
  }

  protected deriveSessionTitle(session: NativeAgentSession): string {
    const firstUser = session.messages.find((message) => message.role === 'user' && message.text.trim())
    if (firstUser) {
      return this.truncateLine(firstUser.text, 64)
    }
    return `${NATIVE_AGENT_PROVIDER_LABELS[session.provider]} chat ${session.createdAt}`
  }

  protected deriveSessionPreview(session: NativeAgentSession): string {
    const message = [...session.messages].reverse().find((entry) => entry.text.trim())
    return message ? this.truncateLine(message.text, 120) : ''
  }

  protected truncateLine(text: string, maxLength: number): string {
    const line = text.replace(/\s+/g, ' ').trim()
    return line.length <= maxLength ? line : `${line.slice(0, maxLength - 1)}…`
  }

  protected isSessionIndex(value: unknown): value is NativeChatSessionIndex {
    if (!value || typeof value !== 'object') {
      return false
    }
    const record = value as Record<string, unknown>
    return (
      typeof record.id === 'string' &&
      isNativeAgentProvider(record.provider) &&
      typeof record.cwd === 'string' &&
      typeof record.title === 'string' &&
      typeof record.preview === 'string' &&
      typeof record.createdAt === 'string' &&
      typeof record.updatedAt === 'string' &&
      typeof record.messageCount === 'number'
    )
  }

  protected readPromptHistory(): NativePromptHistoryEntry[] {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.promptHistoryPath, 'utf8'))
      return Array.isArray(parsed) ? parsed.filter(this.isPromptHistoryEntry) : []
    } catch {
      return []
    }
  }

  protected writePromptHistory(entries: NativePromptHistoryEntry[]): void {
    this.ensureHistoryDirs()
    fs.writeFileSync(this.promptHistoryPath, `${JSON.stringify(entries, null, 2)}\n`, 'utf8')
  }

  protected recordPrompt(provider: NativeAgentProvider, cwd: string, text: string): void {
    const trimmed = text.trim()
    if (!trimmed) {
      return
    }
    const entries = this.readPromptHistory()
    const latest = entries
      .filter((entry) => entry.provider === provider && entry.cwd === cwd)
      .sort((a, b) => b.sentAt.localeCompare(a.sentAt))[0]
    if (latest?.text === trimmed) {
      return
    }
    const next = [
      { provider, cwd, text: trimmed, sentAt: nowIso() },
      ...entries,
    ].slice(0, 2000)
    this.writePromptHistory(next)
  }

  protected isPromptHistoryEntry(value: unknown): value is NativePromptHistoryEntry {
    if (!value || typeof value !== 'object') {
      return false
    }
    const record = value as Record<string, unknown>
    return (
      isNativeAgentProvider(record.provider) &&
      typeof record.cwd === 'string' &&
      typeof record.text === 'string' &&
      typeof record.sentAt === 'string'
    )
  }

  protected createAdapter(provider: NativeAgentProvider, record: SessionRecord): Adapter {
    if (provider === 'codex') {
      return new CodexAcpAdapter(record, () => this.publish(record))
    }
    if (provider === 'claude') {
      // #27724 checkpoint 3 migrates Claude to its installed ACP adapter;
      // until then the direct SDK path keeps serving embedded Claude chat.
      return new ClaudeNativeAdapter(record, () => this.publish(record))
    }
    const launch = this.resolveProviderLaunch(provider)
    return new AcpAgentAdapter(launch, record, () => this.publish(record))
  }

  /**
   * Resolves the exact launch configuration for a provider's locally
   * detected or explicitly configured ACP entry point. Availability is
   * never inferred from settings folders, and nothing is fetched or
   * installed at launch time.
   */
  protected resolveProviderLaunch(provider: NativeAgentProvider): AcpAgentLaunchConfig {
    const launch = this.detectProviderLaunch(provider)
    if (!launch) {
      const descriptor = getAcpProviderDescriptor(provider)
      throw new Error(
        `${descriptor.label} is not available for embedded chat. ${descriptor.installHint}`,
      )
    }
    return launch
  }

  protected detectProviderLaunch(provider: NativeAgentProvider): DetectedAcpProviderLaunch | undefined {
    return detectAcpProviderLaunch(provider, this.detectionContext())
  }

  protected requireSession(sessionId: string): SessionRecord {
    const record = this.sessions.get(sessionId)
    if (!record) {
      throw new Error(`Unknown native agent session: ${sessionId}`)
    }
    return record
  }

  protected formatUserInput(input: SendNativeAgentMessageInput): string {
    const context = input.context
    if (!context) {
      return input.text
    }
    const parts = [input.text]
    if (context.selectedEntityId) {
      parts.push(`Selected RO-Crate entity: ${context.selectedEntityId}`)
    }
    if (context.validationErrors?.length) {
      parts.push(
        `Current validation errors:\n${context.validationErrors
          .slice(0, 10)
          .map((error) => `- ${error.entityId ?? 'unknown'} ${error.fieldLabel ?? error.fieldName ?? ''}: ${error.error ?? ''}`)
          .join('\n')}`,
      )
    }
    return parts.join('\n\n')
  }

  protected publish(record: SessionRecord): void {
    this.persistSession(record)
    const event = {
      sessionId: record.session.id,
      session: this.clone(record.session),
    }
    this.onDidChangeSessionEmitter.fire(event)
    this.client?.notifySessionChanged(event)
  }

  protected clone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T
  }
}
