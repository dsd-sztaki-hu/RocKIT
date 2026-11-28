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

  for (const message of messages) {
    if (message.role === 'system') {
      if (message.notice) {
        items.push({ type: 'notice', message })
      }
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
