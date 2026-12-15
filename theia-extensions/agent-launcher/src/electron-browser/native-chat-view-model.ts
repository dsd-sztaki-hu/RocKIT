// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import type {
  NativeAgentMessage,
  NativeAgentSession,
} from '../common/native-agent-protocol'

/**
 * Pure view-model helpers for the native agent chat widget (#27724): the
 * message timeline the chat renders and the staleness rule for backend
 * completions. Kept free of React and Theia dependencies so the behavior
 * is directly covered by specs.
 */

export type NativeAgentTimelineItem =
  | { type: 'message'; message: NativeAgentMessage }
  | { type: 'notice'; message: NativeAgentMessage }
  | {
      type: 'assistant-turn'
      id: string
      assistants: NativeAgentMessage[]
      activities: NativeAgentMessage[]
    }

/** A submitted prompt shown locally until the backend admits it on the ACP wire. */
export interface OptimisticUserMessage {
  sessionId: string
  message: NativeAgentMessage
  insertAt: number
  knownMessageIds: string[]
}

/**
 * Keep failed or stopped prompts visible in the open chat without admitting
 * them to the persisted conversation or replaying them to a later agent.
 * Match newest attempts first so a successful retry with the same text does
 * not hide an earlier attempt that never reached the provider.
 */
export function unmatchedOptimisticUserMessages(
  session: NativeAgentSession,
  pending: OptimisticUserMessage[],
): OptimisticUserMessage[] {
  const matchedIds = new Set<string>()
  const unmatched: OptimisticUserMessage[] = []
  for (let index = pending.length - 1; index >= 0; index -= 1) {
    const attempt = pending[index]
    if (attempt.sessionId !== session.id) {
      unmatched.unshift(attempt)
      continue
    }
    const actual = session.messages.find((message) =>
      message.role === 'user' &&
      message.text === attempt.message.text &&
      !attempt.knownMessageIds.includes(message.id) &&
      !matchedIds.has(message.id),
    )
    if (actual) {
      matchedIds.add(actual.id)
    } else {
      unmatched.unshift(attempt)
    }
  }
  return unmatched
}

export function visibleNativeAgentMessages(
  session: NativeAgentSession,
  pending: OptimisticUserMessage[],
): NativeAgentMessage[] {
  const messages = [...session.messages]
  let inserted = 0
  for (const attempt of unmatchedOptimisticUserMessages(session, pending)) {
    if (attempt.sessionId !== session.id) {
      continue
    }
    messages.splice(Math.min(attempt.insertAt + inserted, messages.length), 0, attempt.message)
    inserted += 1
  }
  return messages
}

/** Only the latest assistant output in the running turn can still be streaming. */
export function activeStreamingAssistantId(
  session: NativeAgentSession | undefined,
  pending: OptimisticUserMessage[],
): string | undefined {
  if (!session || session.status !== 'running') {
    return undefined
  }
  const messages = visibleNativeAgentMessages(session, pending)
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role === 'user') {
      break
    }
    if (message.role === 'assistant' || message.role === 'activity' || message.role === 'error') {
      return message.role === 'assistant' && message.streaming ? message.id : undefined
    }
  }
  return undefined
}

export interface NativeAgentWorkingState {
  show: boolean
  action?: { name: string; status: 'running' | 'done' | 'fail' }
}

/** Show an in-chat wait only when the current turn has no streaming answer. */
export function nativeAgentWorkingState(
  session: NativeAgentSession | undefined,
  pending: OptimisticUserMessage[],
  sending: boolean,
): NativeAgentWorkingState {
  if (!session || (session.status !== 'running' && !sending)) {
    return { show: false }
  }
  const messages = visibleNativeAgentMessages(session, pending)
  let lastUserIndex = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'user') {
      lastUserIndex = index
      break
    }
  }
  const currentTurn = messages.slice(lastUserIndex + 1)
  if (activeStreamingAssistantId(session, pending)) {
    return { show: false }
  }
  const tool = [...currentTurn].reverse().find((message) =>
    message.role === 'activity' && message.text.startsWith('Tool: '),
  )
  if (!tool) {
    return { show: true }
  }
  const detail = tool.details?.find((entry) => entry.language === 'json' && entry.title === 'Tool call')
  let status: 'running' | 'done' | 'fail' = 'running'
  if (detail) {
    try {
      const value = JSON.parse(detail.text)
      const reported = String(value.status ?? '').toLowerCase()
      if (['completed', 'success', 'succeeded'].includes(reported)) {
        status = 'done'
      } else if (['failed', 'error', 'cancelled'].includes(reported)) {
        status = 'fail'
      }
    } catch {
      // Older activity details may not contain structured tool status.
    }
  }
  return { show: true, action: { name: tool.text.slice('Tool: '.length), status } }
}

/**
 * Builds the chat timeline from a session's messages. System messages
 * stay hidden technical chatter unless the backend marked them as a
 * user-facing notice (`notice`): the actionable reason a chat is
 * read-only and the note that a new provider session continues an
 * earlier transcript are shown as notices, while start/stop/sign-in
 * bookkeeping never floods the timeline. Assistant messages group into
 * turns with their trailing activity, exactly as before.
 */
export function buildNativeAgentTimeline(
  messages: NativeAgentMessage[],
): NativeAgentTimelineItem[] {
  const items: NativeAgentTimelineItem[] = []
  let activeAssistantTurn: Extract<NativeAgentTimelineItem, { type: 'assistant-turn' }> | undefined
  let userTurnSeen = false

  for (const message of messages) {
    if (message.role === 'user') userTurnSeen = true
    if (message.role === 'system') {
      if (message.notice) {
        items.push({ type: 'notice', message })
      }
      continue
    }
    // ACP initialization can emit stderr, approval-mode changes and even a
    // "Startup" tool event while loading model options. These are setup
    // diagnostics, not a response to a user prompt; keep them out of the
    // empty chat while preserving errors and the recorded transcript.
    if (message.role === 'activity' && !userTurnSeen) {
      continue
    }
    if (message.role === 'assistant') {
      if (!activeAssistantTurn) {
        activeAssistantTurn = {
          type: 'assistant-turn',
          id: message.id,
          assistants: [],
          activities: [],
        }
        items.push(activeAssistantTurn)
      }
      activeAssistantTurn.assistants.push(message)
      continue
    }

    if ((message.role === 'activity' || message.role === 'error') && activeAssistantTurn) {
      activeAssistantTurn.activities.push(message)
      continue
    }

    activeAssistantTurn = undefined
    items.push({ type: 'message', message })
  }

  return items
}

/**
 * True when a backend completion — a send's returned session, a refresh
 * snapshot, a sign-in result — still belongs to the chat this widget is
 * currently showing. The widget switches chats without tearing down
 * (the history picker reopens another stored chat in place), so a
 * request that settles after a switch must never write the old session
 * back into the widget or reschedule refreshes for it: its outcome
 * already reached the old chat through the session event stream.
 */
export function sessionCompletionIsCurrent(
  current: Pick<NativeAgentSession, 'id'> | undefined,
  sessionId: string | undefined,
): boolean {
  return current !== undefined && current.id === sessionId
}

/**
 * True when a backend completion may still write through to the widget:
 * the widget must be alive (not disposed) and showing the completion's
 * session. A completion that settles after the widget was disposed — a
 * history reopen still pending, a refresh in flight — is dropped and its
 * late-returned backend session closed instead, so a gone widget neither
 * leaks a backend session (and its single-writer slot) nor fires side
 * effects (the Dataverse replacement prompt) from a stale completion.
 */
export function widgetAcceptsSessionCompletion(
  current: Pick<NativeAgentSession, 'id'> | undefined,
  sessionId: string | undefined,
  widgetDisposed: boolean,
): boolean {
  return !widgetDisposed && sessionCompletionIsCurrent(current, sessionId)
}

/**
 * True when a Dataverse RO-Crate replacement confirmation may still be
 * applied: the user accepted AND the widget that asked is still alive. The
 * confirmation dialog is application-level, so it stays open (and can be
 * accepted) after its chat widget was disposed — an acceptance that
 * resolves afterwards must not replace the local ro-crate-metadata.json
 * or change the app state, because the chat that owed the answer is gone.
 */
export function dataverseReplacementMayApply(
  accepted: boolean | undefined,
  widgetDisposed: boolean,
): boolean {
  return Boolean(accepted) && !widgetDisposed
}
