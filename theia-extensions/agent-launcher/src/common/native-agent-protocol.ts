// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import type { Event } from '@theia/core/lib/common/event'

export const NativeAgentService = Symbol('NativeAgentService')
export const NativeAgentServer = Symbol('NativeAgentServer')
export const NATIVE_AGENT_SERVICE_PATH = '/services/rockit-native-agent'

export type NativeAgentProvider =
  | 'codex'
  | 'claude'
  | 'opencode'
  | 'gemini'
  | 'antigravity'
  | 'qwen'
  | 'deepseek'
  | 'zcode'
  | 'pi'

/** All provider IDs that can back an embedded chat (#27724). */
export const NATIVE_AGENT_PROVIDER_IDS: readonly NativeAgentProvider[] = [
  'codex',
  'claude',
  'opencode',
  'gemini',
  'antigravity',
  'qwen',
  'deepseek',
  'zcode',
  'pi',
]

/** User-facing label per provider ID. */
export const NATIVE_AGENT_PROVIDER_LABELS: Readonly<Record<NativeAgentProvider, string>> = {
  codex: 'Codex',
  claude: 'Claude',
  opencode: 'OpenCode',
  gemini: 'Gemini CLI',
  antigravity: 'Antigravity',
  qwen: 'Qwen Code',
  deepseek: 'DeepSeek Harness',
  zcode: 'ZCode',
  pi: 'Pi Coding Agent',
}

export function isNativeAgentProvider(value: unknown): value is NativeAgentProvider {
  return (
    typeof value === 'string' &&
    (NATIVE_AGENT_PROVIDER_IDS as readonly string[]).includes(value)
  )
}

export type NativeAgentRole = 'user' | 'assistant' | 'system' | 'activity' | 'error'
export type NativeAgentSessionStatus = 'starting' | 'ready' | 'running' | 'error' | 'closed'

/**
 * The kinds of system message the chat timeline shows as a user-facing
 * notice instead of hiding them as technical chatter: the actionable
 * reason a chat is read-only, and the note that a new provider session
 * continues an earlier transcript. Every other system message stays out
 * of the timeline.
 */
export type NativeAgentNoticeKind = 'read-only' | 'new-provider-session'

/**
 * Embedded-chat availability of one provider, resolved from the locally
 * installed ACP entry point and, for Codex and Claude, the user-installed
 * CLI the adapter launches. A settings folder or an installed underlying CLI
 * alone never makes a provider available; the adapter must also be present
 * (RocKIT ships the Codex and Claude ACP adapters).
 */
export interface NativeAgentProviderStatus {
  provider: NativeAgentProvider
  label: string
  available: boolean
  /** Detected entry point or the reason/install hint when unavailable. */
  detail?: string
}

export interface NativeAgentMessage {
  id: string
  role: NativeAgentRole
  text: string
  createdAt: string
  streaming?: boolean
  details?: NativeAgentMessageDetail[]
  /**
   * Present only on the system messages the timeline must surface as a
   * user-facing notice ({@link NativeAgentNoticeKind}); every other
   * system message is technical chatter the timeline keeps hiding.
   */
  notice?: NativeAgentNoticeKind
}

export interface NativeAgentMessageDetail {
  title: string
  text: string
  language?: string
}

/** ACP wire messages echoed in diagnostics are not user-facing activity. */
export function isAcpProtocolFrame(line: string): boolean {
  try {
    const frame = JSON.parse(line)
    return frame?.jsonrpc === '2.0' &&
      (typeof frame.method === 'string' || frame.id !== undefined)
  } catch {
    return false
  }
}

export interface NativeAgentSession {
  id: string
  provider: NativeAgentProvider
  cwd: string
  status: NativeAgentSessionStatus
  createdAt: string
  updatedAt: string
  messages: NativeAgentMessage[]
  lastError?: string
  /**
   * The stored chat this live session persists to. Every open of a saved
   * chat gets its own independent live {@link id} (so one widget or window
   * can never replace or close another's live backend record), while the
   * transcript keeps accumulating under this stored identity. A brand-new
   * chat persists under its own live id. Runtime state; never persisted —
   * the stored file carries the stored id, not the live one.
   */
  storedChatId?: string
  /**
   * True while the chat is reopened read-only because its provider entry
   * point is no longer installed: the transcript is history RocKIT already
   * owns, so it stays readable (and listed in the chat history), but the
   * chat must not be presented as send-capable and no adapter runs for it.
   * Runtime state; never persisted.
   */
  readOnly?: boolean
  /**
   * A permission request from the agent awaiting the user's choice.
   * RocKIT never silently approves; the pending request is not persisted.
   */
  pendingPermission?: NativeAgentPermissionRequest
  /** Model choices reported by this live ACP session; never persisted. */
  model?: NativeAgentModelOption
  /** Reasoning/effort choices reported by this live ACP session; never persisted. */
  effort?: NativeAgentModelOption
}

export interface NativeAgentModelOption {
  configId: string
  currentValue: string
  options: Array<{ value: string; name: string }>
  /** Older ACP agents expose models separately from configOptions. */
  setModelMethod?: 'session/set_model'
}

export interface NativeAgentPermissionOption {
  optionId: string
  name: string
  kind: string
}

export interface NativeAgentPermissionRequest {
  /**
   * Opaque RocKIT-generated token identifying this pending request in the
   * UI, independent of the connection-local ACP request id (which a fresh
   * connection can reuse). Answers must carry it back, so a click on a
   * stale card — after a reconnect, a replaced request offering the same
   * option ids, or a chat switch — can never answer a different request.
   */
  requestId: string
  /** Human-readable summary of what the agent wants to do. */
  title: string
  /**
   * Optional plain-text context for the request: the standard v2
   * `description`/`subject` or the v1 `toolCall` action, shown as safe text.
   */
  description?: string
  options: NativeAgentPermissionOption[]
}

/**
 * Matches error texts about credentials. Shared by the backend (decorating
 * agent errors with sign-in instructions) and the browser (offering the
 * in-chat sign-in action after such an error).
 */
const NATIVE_AUTH_FAILURE_PATTERN =
  /(auth|login|log in|sign in|credential|api[_ ]?key|unauthorized|forbidden|401|403)/i

/** True when an error text is about credentials. */
export function looksLikeNativeAuthFailure(message: string | undefined): boolean {
  return Boolean(message) && NATIVE_AUTH_FAILURE_PATTERN.test(message as string)
}

export interface StartNativeAgentSessionInput {
  provider: NativeAgentProvider
  cwd: string
  resumeSessionId?: string
  mcpServer?: NativeAgentMcpServer
  /**
   * Open the chat read-only even when the provider's entry point is
   * installed and the transcript could be continued: the caller (an
   * offline history widget) never resolved the RO-Crate MCP connection,
   * and no send-capable session may exist without it. The stored
   * transcript stays readable; no adapter is created or started.
   */
  historyOnly?: boolean
}

export interface NativeAgentMcpServer {
  name: string
  command: string
  args: string[]
  env: Record<string, string>
}

export interface SendNativeAgentMessageInput {
  sessionId: string
  text: string
  context?: NativeAgentTurnContext
}

export interface NativeAgentTurnContext {
  selectedEntityId?: string
  validationErrors?: Array<{
    entityId?: string
    fieldName?: string
    fieldLabel?: string
    error?: string
  }>
}

export interface NativeAgentSessionEvent {
  sessionId: string
  session: NativeAgentSession
}

export interface NativeChatSessionIndex {
  id: string
  provider: NativeAgentProvider
  cwd: string
  title: string
  preview: string
  createdAt: string
  updatedAt: string
  messageCount: number
}

export interface NativePromptHistoryEntry {
  provider: NativeAgentProvider
  cwd: string
  text: string
  sentAt: string
}

export interface NativeAgentClient {
  notifySessionChanged(event: NativeAgentSessionEvent): void
}

export interface NativeAgentServer {
  setClient(client: NativeAgentClient | undefined): void
  /** Current embedded-chat availability of every registered provider. */
  listAcpProviders(): Promise<NativeAgentProviderStatus[]>
  /** Re-runs detection and returns the refreshed availability. */
  refreshAcpProviders(): Promise<NativeAgentProviderStatus[]>
  startSession(input: StartNativeAgentSessionInput): Promise<NativeAgentSession>
  getSession(sessionId: string): Promise<NativeAgentSession | undefined>
  listChatSessions(input?: { cwd?: string; provider?: NativeAgentProvider }): Promise<NativeChatSessionIndex[]>
  deleteChatSession(sessionId: string): Promise<void>
  clearChatSessions(input?: { cwd?: string; provider?: NativeAgentProvider }): Promise<number>
  renameChatSession(sessionId: string, title: string): Promise<NativeChatSessionIndex | undefined>
  listPromptHistory(input: { cwd: string; provider: NativeAgentProvider; query?: string; limit?: number }): Promise<NativePromptHistoryEntry[]>
  sendMessage(input: SendNativeAgentMessageInput): Promise<NativeAgentSession>
  loadModelOptions(sessionId: string): Promise<NativeAgentSession>
  setModel(sessionId: string, modelId: string): Promise<NativeAgentSession>
  setEffort(sessionId: string, effortId: string): Promise<NativeAgentSession>
  /**
   * Answers the session's pending permission request. The requestId is the
   * RocKIT-generated token of the card the user clicked and the sessionId
   * is the session that card belongs to; a stale token or a session that no
   * longer exists is rejected, so a stale click never answers a newer
   * request. An omitted option declines it; RocKIT never approves on the
   * user's behalf.
   */
  respondToPermission(
    sessionId: string,
    requestId: string,
    optionId?: string,
  ): Promise<NativeAgentSession | undefined>
  /**
   * Runs the agent's standard ACP sign-in (the `authenticate` request with an
   * advertised agent-side method). Only browser-driven methods are used; no
   * credentials pass through RocKIT.
   */
  authenticate(sessionId: string): Promise<NativeAgentSession | undefined>
  cancel(sessionId: string): Promise<NativeAgentSession | undefined>
  closeSession(sessionId: string): Promise<void>
}

export interface NativeAgentService {
  readonly onDidChangeSession: Event<NativeAgentSessionEvent>
  listAcpProviders(): Promise<NativeAgentProviderStatus[]>
  refreshAcpProviders(): Promise<NativeAgentProviderStatus[]>
  startSession(input: StartNativeAgentSessionInput): Promise<NativeAgentSession>
  getSession(sessionId: string): Promise<NativeAgentSession | undefined>
  listChatSessions(input?: { cwd?: string; provider?: NativeAgentProvider }): Promise<NativeChatSessionIndex[]>
  deleteChatSession(sessionId: string): Promise<void>
  clearChatSessions(input?: { cwd?: string; provider?: NativeAgentProvider }): Promise<number>
  renameChatSession(sessionId: string, title: string): Promise<NativeChatSessionIndex | undefined>
  listPromptHistory(input: { cwd: string; provider: NativeAgentProvider; query?: string; limit?: number }): Promise<NativePromptHistoryEntry[]>
  sendMessage(input: SendNativeAgentMessageInput): Promise<NativeAgentSession>
  loadModelOptions(sessionId: string): Promise<NativeAgentSession>
  setModel(sessionId: string, modelId: string): Promise<NativeAgentSession>
  setEffort(sessionId: string, effortId: string): Promise<NativeAgentSession>
  respondToPermission(
    sessionId: string,
    requestId: string,
    optionId?: string,
  ): Promise<NativeAgentSession | undefined>
  authenticate(sessionId: string): Promise<NativeAgentSession | undefined>
  cancel(sessionId: string): Promise<NativeAgentSession | undefined>
  closeSession(sessionId: string): Promise<void>
}
