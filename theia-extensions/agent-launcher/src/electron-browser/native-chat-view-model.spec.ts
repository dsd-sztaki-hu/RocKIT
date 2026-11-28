// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { expect } from 'chai'
import type { NativeAgentMessage } from '../common/native-agent-protocol'
import {
  buildNativeAgentTimeline,
  dataverseReplacementMayApply,
  sessionCompletionIsCurrent,
  widgetAcceptsSessionCompletion,
} from './native-chat-view-model'

function message(
  overrides: Partial<NativeAgentMessage> & Pick<NativeAgentMessage, 'id' | 'role'>,
): NativeAgentMessage {
  return {
    text: `text of ${overrides.id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

describe('native chat timeline', () => {
  it('keeps unmarked system messages out of the timeline', () => {
    const timeline = buildNativeAgentTimeline([
      message({ id: 'sys-1', role: 'system', text: 'Native Codex chat started for /tmp/crate.' }),
      message({ id: 'user-1', role: 'user' }),
      message({ id: 'sys-2', role: 'system', text: 'The prompt was not sent: the turn was stopped.' }),
    ])
    expect(timeline.map((item) => item.type)).to.deep.equal(['message'])
    expect((timeline[0] as { message: NativeAgentMessage }).message.id).to.equal('user-1')
  })

  it('shows the marked read-only reason as a notice', () => {
    const timeline = buildNativeAgentTimeline([
      message({ id: 'sys-1', role: 'system', text: 'Native chat started.' }),
      message({
        id: 'notice-1',
        role: 'system',
        notice: 'read-only',
        text: 'This chat is already open in another RocKIT window and stays read-only here.',
      }),
      message({ id: 'user-1', role: 'user' }),
    ])
    expect(timeline.map((item) => item.type)).to.deep.equal(['notice', 'message'])
    const notice = timeline[0] as { message: NativeAgentMessage }
    expect(notice.message.id).to.equal('notice-1')
    expect(notice.message.notice).to.equal('read-only')
  })

  it('shows the new-provider-session notice the timeline previously ignored', () => {
    const timeline = buildNativeAgentTimeline([
      message({
        id: 'notice-1',
        role: 'system',
        notice: 'new-provider-session',
        text: 'This chat could not be resumed; a new agent session will be started.',
      }),
    ])
    expect(timeline).to.have.lengthOf(1)
    expect(timeline[0].type).to.equal('notice')
  })

  it('still groups assistant turns with their trailing activity', () => {
    const timeline = buildNativeAgentTimeline([
      message({ id: 'user-1', role: 'user' }),
      message({ id: 'a-1', role: 'assistant', streaming: true }),
      message({ id: 'act-1', role: 'activity', text: 'Tool: read_crate' }),
      message({ id: 'a-2', role: 'assistant' }),
      message({ id: 'err-1', role: 'error' }),
      message({ id: 'user-2', role: 'user' }),
    ])
    expect(timeline.map((item) => item.type)).to.deep.equal([
      'message',
      'assistant-turn',
      'message',
    ])
    const turn = timeline[1] as {
      assistants: NativeAgentMessage[]
      activities: NativeAgentMessage[]
    }
    expect(turn.assistants.map((entry) => entry.id)).to.deep.equal(['a-1', 'a-2'])
    expect(turn.activities.map((entry) => entry.id)).to.deep.equal(['act-1', 'err-1'])
  })

  it('keeps a notice from breaking the assistant-turn grouping around it', () => {
    const timeline = buildNativeAgentTimeline([
      message({ id: 'a-1', role: 'assistant' }),
      message({ id: 'notice-1', role: 'system', notice: 'read-only', text: 'read-only here' }),
      message({ id: 'a-2', role: 'assistant' }),
    ])
    // The notice is its own timeline item between the parts, and the
    // assistant messages around it keep one turn: a system notice never
    // joins a turn's activity trail and never splits the streamed turn
    // it interrupts.
    expect(timeline.map((item) => item.type)).to.deep.equal(['assistant-turn', 'notice'])
    const turn = timeline[0] as { assistants: NativeAgentMessage[] }
    expect(turn.assistants.map((entry) => entry.id)).to.deep.equal(['a-1', 'a-2'])
    expect((timeline[1] as { message: NativeAgentMessage }).message.id).to.equal('notice-1')
  })
})

describe('native chat session completion staleness', () => {
  it('applies a completion for the currently open session', () => {
    expect(sessionCompletionIsCurrent({ id: 'session-1' }, 'session-1')).to.be.true
  })

  it('ignores a completion after the widget switched to another chat', () => {
    expect(sessionCompletionIsCurrent({ id: 'session-2' }, 'session-1')).to.be.false
  })

  it('ignores a completion when no session is open (closed or failed open)', () => {
    expect(sessionCompletionIsCurrent(undefined, 'session-1')).to.be.false
    expect(sessionCompletionIsCurrent(undefined, undefined)).to.be.false
  })
})

describe('native chat widget completion acceptance', () => {
  it('accepts a completion for the session a live widget shows', () => {
    expect(widgetAcceptsSessionCompletion({ id: 'session-1' }, 'session-1', false)).to.be
      .true
  })

  it('ignores a completion after the widget was disposed', () => {
    expect(widgetAcceptsSessionCompletion({ id: 'session-1' }, 'session-1', true)).to.be
      .false
  })

  it('keeps ignoring completions for other sessions or with no open chat', () => {
    expect(widgetAcceptsSessionCompletion({ id: 'session-2' }, 'session-1', false)).to.be
      .false
    expect(widgetAcceptsSessionCompletion(undefined, 'session-1', true)).to.be.false
    expect(widgetAcceptsSessionCompletion(undefined, undefined, true)).to.be.false
  })
})

describe('dataverse replacement confirmation acceptance', () => {
  it('applies an acceptance from a live widget', () => {
    expect(dataverseReplacementMayApply(true, false)).to.be.true
  })

  it('ignores a cancelled or unanswered confirmation', () => {
    expect(dataverseReplacementMayApply(false, false)).to.be.false
    expect(dataverseReplacementMayApply(undefined, false)).to.be.false
  })

  it('ignores an acceptance that resolved after the widget was disposed', () => {
    // The confirmation dialog is application-level and outlives the chat
    // widget that opened it: an acceptance resolving after disposal must
    // not replace the metadata or change the app state.
    expect(dataverseReplacementMayApply(true, true)).to.be.false
  })
})
