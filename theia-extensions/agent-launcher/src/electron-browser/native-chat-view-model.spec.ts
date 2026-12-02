// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { expect } from 'chai'
import { isAcpProtocolFrame, NativeAgentMessage, NativeAgentSession } from '../common/native-agent-protocol'
import {
  activeStreamingAssistantId,
  buildNativeAgentTimeline,
  dataverseReplacementMayApply,
  nativeAgentWorkingState,
  OptimisticUserMessage,
  sessionCompletionIsCurrent,
  unmatchedOptimisticUserMessages,
  visibleNativeAgentMessages,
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

describe('optimistic user messages', () => {
  const session = (messages: NativeAgentMessage[], id = 'session-1') =>
    ({ id, messages, updatedAt: '2026-01-01T00:00:00.000Z' } as NativeAgentSession)
  const pending = (text: string, knownMessageIds: string[] = []): OptimisticUserMessage => ({
    sessionId: 'session-1',
    message: message({ id: `optimistic-${text}`, role: 'user', text }),
    insertAt: knownMessageIds.length,
    knownMessageIds,
  })

  it('shows the submitted prompt before provider startup activity or failure', () => {
    const attempt = pending('hello')
    expect(visibleNativeAgentMessages(session([]), [attempt]).map((entry) => entry.text))
      .to.deep.equal(['hello'])
    const failed = session([
      message({ id: 'activity-1', role: 'activity', text: 'Starting Gemini CLI' }),
      message({ id: 'error-1', role: 'error', text: 'Entry point failed to start' }),
    ])
    expect(visibleNativeAgentMessages(failed, [attempt]).map((entry) => entry.text))
      .to.deep.equal(['hello', 'Starting Gemini CLI', 'Entry point failed to start'])
    expect(unmatchedOptimisticUserMessages(failed, [attempt])).to.deep.equal([attempt])
  })

  it('replaces the optimistic prompt when the backend admits the sent turn', () => {
    const attempt = pending('hello')
    const admitted = session([message({ id: 'user-1', role: 'user', text: 'hello' })])
    expect(unmatchedOptimisticUserMessages(admitted, [attempt])).to.deep.equal([])
    expect(visibleNativeAgentMessages(admitted, [attempt]).map((entry) => entry.id))
      .to.deep.equal(['user-1'])
  })

  it('keeps a failed first attempt visible after a same-text retry succeeds', () => {
    const first = pending('hello')
    const second = pending('hello')
    second.message.id = 'optimistic-retry'
    const admitted = session([message({ id: 'user-2', role: 'user', text: 'hello' })])
    expect(unmatchedOptimisticUserMessages(admitted, [first, second]))
      .to.deep.equal([first])
    expect(visibleNativeAgentMessages(admitted, [first, second]).map((entry) => entry.id))
      .to.deep.equal([first.message.id, 'user-2'])
    expect(visibleNativeAgentMessages(session([], 'another-session'), [first])).to.deep.equal([])
  })

  it('shows Working while a submitted turn has no streaming response', () => {
    const running = session([])
    running.status = 'running'
    expect(nativeAgentWorkingState(running, [pending('hello')], false)).to.deep.equal({ show: true })
    running.status = 'ready'
    expect(nativeAgentWorkingState(running, [pending('hello')], false)).to.deep.equal({ show: false })
    expect(nativeAgentWorkingState(running, [pending('hello')], true)).to.deep.equal({ show: true })
  })

  it('shows the latest reported tool action while waiting, but not a previous turn\'s tool', () => {
    const user = message({ id: 'user-1', role: 'user', text: 'hello' })
    const tool = message({ id: 'tool-1', role: 'activity', text: 'Tool: git status' })
    const running = session([user, tool])
    running.status = 'running'
    expect(nativeAgentWorkingState(running, [], false))
      .to.deep.equal({ show: true, action: { name: 'git status', status: 'running' } })
    expect(nativeAgentWorkingState(running, [pending('next', ['user-1', 'tool-1'])], false))
      .to.deep.equal({ show: true })
  })

  it('uses the streaming assistant row instead of showing a second Working indicator', () => {
    const running = session([
      message({ id: 'user-1', role: 'user', text: 'hello' }),
      message({ id: 'assistant-1', role: 'assistant', text: '', streaming: true }),
    ])
    running.status = 'running'
    expect(nativeAgentWorkingState(running, [], false)).to.deep.equal({ show: false })
    expect(activeStreamingAssistantId(running, [])).to.equal('assistant-1')
  })

  it('animates only the latest output, then shows the latest tool while it runs', () => {
    const running = session([
      message({ id: 'user-1', role: 'user', text: 'hello' }),
      message({ id: 'assistant-1', role: 'assistant', streaming: true }),
      message({ id: 'assistant-2', role: 'assistant', streaming: true }),
    ])
    running.status = 'running'
    expect(activeStreamingAssistantId(running, [])).to.equal('assistant-2')
    expect(nativeAgentWorkingState(running, [], false)).to.deep.equal({ show: false })

    running.messages.push(message({ id: 'tool-1', role: 'activity', text: 'Tool: git status' }))
    expect(activeStreamingAssistantId(running, [])).to.equal(undefined)
    expect(nativeAgentWorkingState(running, [], false))
      .to.deep.equal({ show: true, action: { name: 'git status', status: 'running' } })

    running.messages.push(message({ id: 'assistant-3', role: 'assistant', streaming: true }))
    expect(activeStreamingAssistantId(running, [])).to.equal('assistant-3')
    running.status = 'ready'
    expect(activeStreamingAssistantId(running, [])).to.equal(undefined)
  })

  it('labels completed tools as completed while the agent continues working', () => {
    const tool = message({
      id: 'tool-1',
      role: 'activity',
      text: 'Tool: mcp.rocrate.apply_changes',
      details: [{ title: 'Tool call', language: 'json', text: JSON.stringify({ status: 'pending' }) }],
    })
    const running = session([message({ id: 'user-1', role: 'user' }), tool])
    running.status = 'running'
    expect(nativeAgentWorkingState(running, [], false).action?.status).to.equal('running')
    tool.details![0].text = JSON.stringify({ status: 'completed' })
    expect(nativeAgentWorkingState(running, [], false)).to.deep.equal({
      show: true,
      action: { name: 'mcp.rocrate.apply_changes', status: 'done' },
    })
  })

})

describe('native chat timeline', () => {
  it('hides setup activity before the first prompt', () => {
    const timeline = buildNativeAgentTimeline([
      message({ id: 'startup', role: 'activity', text: 'Tool: Startup' }),
      message({ id: 'user-1', role: 'user' }),
      message({ id: 'tool-1', role: 'activity', text: 'Tool: read_crate' }),
    ])
    expect(timeline.map((item) => item.type)).to.deep.equal(['message', 'message'])
    expect((timeline[1] as { message: NativeAgentMessage }).message.id).to.equal('tool-1')
  })
  it('recognizes echoed ACP frames without hiding ordinary diagnostics', () => {
    expect(isAcpProtocolFrame(JSON.stringify({
      jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk' } },
    }))).to.equal(true)
    expect(isAcpProtocolFrame('The process could not start')).to.equal(false)
    expect(isAcpProtocolFrame('{"error":"missing credentials"}')).to.equal(false)
  })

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
