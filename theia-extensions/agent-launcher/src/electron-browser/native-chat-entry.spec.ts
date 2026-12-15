// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { expect } from 'chai'
import type {
  NativeAgentProvider,
  NativeChatSessionIndex,
} from '../common/native-agent-protocol'
import {
  isStoredChatScopeReachable,
  planNativeChatOpen,
  resolveNativeChatLaunchTarget,
} from './native-chat-entry'

function storedSession(
  overrides: Partial<NativeChatSessionIndex>,
): NativeChatSessionIndex {
  return {
    id: 'session-1',
    provider: 'claude',
    cwd: '/tmp/crate',
    title: 'Old chat',
    preview: 'old answer',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 2,
    ...overrides,
  }
}

describe('native chat launch target', () => {
  it('starts a new chat when the provider entry point is available', () => {
    expect(resolveNativeChatLaunchTarget(true, [])).to.deep.equal({ kind: 'new-chat' })
    // Availability wins even when saved chats exist: an installed provider
    // opens a fresh chat and reaches its history from there.
    expect(
      resolveNativeChatLaunchTarget(true, [storedSession({ id: 's1' })]),
    ).to.deep.equal({
      kind: 'new-chat',
    })
  })

  it('reopens the most recent saved chat when the entry point disappeared', () => {
    const sessions = [
      storedSession({ id: 'newest', updatedAt: '2026-02-01T00:00:00.000Z' }),
      storedSession({ id: 'oldest', updatedAt: '2026-01-01T00:00:00.000Z' }),
    ]
    expect(resolveNativeChatLaunchTarget(false, sessions)).to.deep.equal({
      kind: 'stored-history',
      resumeSessionId: 'newest',
    })
    // An availability that was never loaded is treated as unavailable:
    // history stays reachable rather than being gated on a failed scan.
    expect(resolveNativeChatLaunchTarget(undefined, sessions)).to.deep.equal({
      kind: 'stored-history',
      resumeSessionId: 'newest',
    })
  })

  it('reports an unavailable provider with no saved chats', () => {
    expect(resolveNativeChatLaunchTarget(false, [])).to.deep.equal({
      kind: 'unavailable',
    })
    expect(resolveNativeChatLaunchTarget(undefined, [])).to.deep.equal({
      kind: 'unavailable',
    })
  })
})

describe('native chat open plan', () => {
  it('selects the read-only history target before MCP resolution or crate writes', () => {
    const sessions = [
      storedSession({ id: 'newest', updatedAt: '2026-02-01T00:00:00.000Z' }),
    ]
    // A disappeared provider's saved chat opens read-only: no MCP launch
    // is required (the reopen stays independent of its availability) and
    // no agent instruction files are written into the crate.
    expect(planNativeChatOpen(false, sessions)).to.deep.equal({
      kind: 'stored-history',
      resumeSessionId: 'newest',
      wantsMcpServer: false,
      wantsAgentFiles: false,
    })
    expect(planNativeChatOpen(undefined, sessions)).to.deep.equal({
      kind: 'stored-history',
      resumeSessionId: 'newest',
      wantsMcpServer: false,
      wantsAgentFiles: false,
    })
  })

  it('a new chat for an installed provider requires the MCP launch and may write instructions', () => {
    expect(planNativeChatOpen(true, [storedSession({ id: 's1' })])).to.deep.equal({
      kind: 'new-chat',
      wantsMcpServer: true,
      wantsAgentFiles: true,
    })
  })

  it('an unavailable provider with no saved chats opens nothing', () => {
    expect(planNativeChatOpen(false, [])).to.deep.equal({
      kind: 'unavailable',
      wantsMcpServer: true,
      wantsAgentFiles: true,
    })
  })
})

describe('stored chat scope reachability', () => {
  const scopes = new Map<NativeAgentProvider, ReadonlySet<string>>([
    ['claude', new Set<string>(['/tmp/crate', '/tmp/other crate'])],
  ])

  it('is reachable for the provider and crate with stored chats', () => {
    expect(isStoredChatScopeReachable(scopes, 'claude', '/tmp/crate')).to.be.true
    expect(isStoredChatScopeReachable(scopes, 'claude', '/tmp/other crate')).to.be.true
  })

  it('stays scoped: another crate or provider is not reachable', () => {
    expect(isStoredChatScopeReachable(scopes, 'claude', '/tmp/no-chats')).to.be.false
    expect(isStoredChatScopeReachable(scopes, 'opencode', '/tmp/crate')).to.be.false
  })

  it('is not reachable without a crate, a scope entry, or any scopes', () => {
    expect(isStoredChatScopeReachable(scopes, 'claude', undefined)).to.be.false
    expect(isStoredChatScopeReachable(scopes, 'gemini', '/tmp/crate')).to.be.false
    expect(isStoredChatScopeReachable(undefined, 'claude', '/tmp/crate')).to.be.false
    expect(
      isStoredChatScopeReachable(
        new Map<NativeAgentProvider, ReadonlySet<string>>(),
        'claude',
        '/tmp/crate',
      ),
    ).to.be.false
  })
})
