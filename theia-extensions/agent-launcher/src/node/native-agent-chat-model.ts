// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import type {
  NativeAgentMessage,
  NativeAgentMcpServer,
  NativeAgentNoticeKind,
  NativeAgentSession,
} from '../common/native-agent-protocol'

/**
 * Provider-neutral chat model pieces shared by the agent adapters and the
 * native agent service. Keeping them here lets the ACP client
 * (`acp-agent-adapter.ts`) and the service stay decoupled.
 */

export const ROCKIT_AGENT_CONTEXT_PROMPT = [
  'You are embedded in RocKIT as an RO-Crate data steward. Prefer RO-Crate MCP tools for metadata edits and keep responses concise.',
  'You are launched from inside RocKIT.',
  'The configured RO-Crate MCP server is called RO-Crate MCP and VibeARP. When the user says either call name, use the configured RO-Crate MCP tools (often shown as rocrate); do not search for another MCP server.',
  'Before doing RO-Crate work, call the RO-Crate MCP tool `set_agent_session_context` with {"launchContext":"inside_rockit","editorAlreadyOpen":true}.',
  'Because RocKIT is already open for this session, do not suggest opening AROMA after edits.',
].join('\n')

const RESTORED_CHAT_CONTEXT_MAX_CHARS = 24000

/** The per-provider conversation driver behind a native chat session. */
export interface Adapter {
  /**
   * Sends one prompt. `onDispatched` is the dispatch admission: the
   * adapter invokes it synchronously at its point of no return — the
   * moment the prompt is written to the agent's wire — so the caller can
   * admit the user's message into the persisted transcript and prompt
   * history exactly when the agent actually received it. A prompt stopped
   * before dispatch (failed negotiation, session setup failure, timeout,
   * or an explicit stop) is never admitted anywhere.
   */
  send(text: string, onDispatched?: () => void): Promise<void>
  /**
   * Requests turn cancellation. Resolves `true` when the turn is over (the
   * chat can accept a new prompt) and `false` when the peer is still working
   * after the bounded acknowledgement wait. A stop that arrives while the
   * prompt has not been dispatched yet prevents its dispatch.
   */
  cancel(): Promise<boolean>
  dispose(): void
  /**
   * Answers the session's pending permission request. The requestId is the
   * RocKIT-generated token of the card the user clicked; it must match the
   * pending request's own token, so a stale click (reconnect, replaced
   * request, chat switch) never answers a newer one.
   */
  respondToPermission?(requestId: string, optionId?: string): void
  /**
   * True while a turn is running or a prompt is between entry and dispatch.
   * Lets the service keep the session's running status accurate when a
   * stopped-during-startup send reports back while a later send already
   * took over the turn.
   */
  isBusy?(): boolean
  /**
   * Runs the agent's standard ACP sign-in (`authenticate`), using only
   * browser-driven agent-side methods; credentials never pass RocKIT.
   */
  authenticate?(): Promise<void>
  loadModelOptions?(): Promise<void>
  setModel?(modelId: string): Promise<void>
  setEffort?(effortId: string): Promise<void>
  /**
   * Synchronous teardown for backend shutdown: hard-kills the owned process
   * tree without waiting for protocol close. Optional because not every
   * adapter owns a process.
   */
  disposeForShutdown?(): void
}

export type SessionRecord = {
  session: NativeAgentSession
  adapter?: Adapter
  title?: string
  providerSessionId?: string
  mcpServer?: NativeAgentMcpServer
  /**
   * The stored chat id this live record persists to (`session.id` for a
   * brand-new chat). Independent of the live session id, so two opens of
   * the same saved chat keep separate live records — one can never replace
   * or close the other's — while exactly one of them, the reserved single
   * writer, accumulates the stored transcript.
   */
  storedId?: string
  /**
   * Why a record without an adapter is read-only, when the reason is not
   * simply a missing provider installation: the guarded-send explanation
   * and the chat note use it verbatim (for example the single-writer rule
   * for an extra open of an already-open stored chat, or an offline
   * history reopen whose RO-Crate MCP connection was never prepared).
   * Runtime state; never persisted.
   */
  readOnlyReason?: string
}

export function nowIso(): string {
  return new Date().toISOString()
}

export function id(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

export function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

export function createMessage(
  role: NativeAgentMessage['role'],
  text: string,
  streaming = false,
  details?: NativeAgentMessage['details'],
): NativeAgentMessage {
  return { id: id('msg'), role, text, createdAt: nowIso(), streaming, details }
}

/**
 * Admits a message created with {@link createMessage} into the transcript.
 * Identity-based and idempotent, so a dispatch that reports back twice (or
 * after a later send already admitted newer messages) never duplicates or
 * misplaces the turn.
 */
export function admitMessage(session: NativeAgentSession, message: NativeAgentMessage): void {
  if (session.messages.includes(message)) {
    return
  }
  session.messages.push(message)
  session.updatedAt = message.createdAt
}

export function appendMessage(
  session: NativeAgentSession,
  role: NativeAgentMessage['role'],
  text: string,
  streaming = false,
  details?: NativeAgentMessage['details'],
): NativeAgentMessage {
  const message = createMessage(role, text, streaming, details)
  admitMessage(session, message)
  return message
}

/**
 * Appends a system message the chat timeline shows as a user-facing
 * notice: the actionable reason a chat is read-only, or the note that a
 * new provider session continues an earlier transcript. All other system
 * messages (start/stop/sign-in bookkeeping) stay hidden technical
 * chatter, so this marker is the selective channel between them.
 */
export function appendNoticeMessage(
  session: NativeAgentSession,
  notice: NativeAgentNoticeKind,
  text: string,
): NativeAgentMessage {
  const message = createMessage('system', text)
  message.notice = notice
  admitMessage(session, message)
  return message
}

export function appendToMessage(message: NativeAgentMessage, text: string): void {
  message.text += text
}

export function appendActivity(
  session: NativeAgentSession,
  text: string,
  detailTitle: string,
  detailValue: unknown,
): NativeAgentMessage {
  return appendMessage(session, 'activity', text, false, [
    {
      title: detailTitle,
      text: typeof detailValue === 'string' ? detailValue : prettyJson(detailValue),
      language: typeof detailValue === 'string' ? undefined : 'json',
    },
  ])
}

export function hasRestorableConversation(messages: NativeAgentMessage[]): boolean {
  return messages.some((message) =>
    (message.role === 'user' || message.role === 'assistant') && Boolean(message.text.trim()),
  )
}

export function formatRestoredConversationContext(messages: NativeAgentMessage[], currentText: string): string {
  const transcript = serializeRestoredConversation(messages)
  if (!transcript) {
    return currentText
  }
  return [
    'A previous RocKIT native chat session was reopened. Use the restored transcript below as conversation context, then answer only the newest user message.',
    '',
    '<restored_chat_transcript>',
    transcript,
    '</restored_chat_transcript>',
    '',
    'Newest user message:',
    currentText,
  ].join('\n')
}

function serializeRestoredConversation(messages: NativeAgentMessage[]): string {
  const lines: string[] = []
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant') {
      continue
    }
    const text = message.text.trim()
    if (!text) {
      continue
    }
    lines.push(`## ${message.role} (${message.createdAt})`)
    lines.push(text)
    lines.push('')
  }
  const transcript = lines.join('\n').trim()
  if (transcript.length <= RESTORED_CHAT_CONTEXT_MAX_CHARS) {
    return transcript
  }
  return `[Earlier restored chat omitted; showing the most recent ${RESTORED_CHAT_CONTEXT_MAX_CHARS} characters.]\n${transcript.slice(-RESTORED_CHAT_CONTEXT_MAX_CHARS)}`
}
