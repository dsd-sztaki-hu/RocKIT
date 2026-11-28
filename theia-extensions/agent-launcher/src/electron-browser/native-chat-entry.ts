// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import type {
  NativeAgentProvider,
  NativeChatSessionIndex,
} from '../common/native-agent-protocol'

/**
 * What opening a provider's embedded chat does for one crate (#27724):
 * start a new chat when the provider's ACP entry point is installed, or
 * fall back to the crate's most recent saved chat — read-only — when the
 * entry point disappeared, so stored transcripts stay reachable from the
 * launcher even in a fresh window where nothing is installed. New chats
 * stay installed-only.
 */
export type NativeChatLaunchTarget =
  | { kind: 'new-chat' }
  | { kind: 'stored-history'; resumeSessionId: string }
  | { kind: 'unavailable' }

/**
 * Resolves the launch target for one provider and crate.
 * `storedSessions` must be the provider+crate-scoped saved chats sorted
 * newest first (the order {@link NativeAgentService.listChatSessions}
 * returns): the most recent one is what a history-only entry reopens.
 */
export function resolveNativeChatLaunchTarget(
  available: boolean | undefined,
  storedSessions: NativeChatSessionIndex[],
): NativeChatLaunchTarget {
  if (available === true) {
    return { kind: 'new-chat' }
  }
  const mostRecent = storedSessions[0]
  return mostRecent
    ? { kind: 'stored-history', resumeSessionId: mostRecent.id }
    : { kind: 'unavailable' }
}

/**
 * What opening a provider's embedded chat must do for one crate, beyond
 * resolving the target itself (#27724): a new chat needs the RO-Crate MCP
 * launch (embedded chat depends on it) and the user's opted-in agent
 * instruction files, while a read-only history reopen must stay independent
 * of MCP availability and make zero crate writes — the stored transcript is
 * history RocKIT already owns, so it opens without starting anything.
 */
export type NativeChatOpenPlan = NativeChatLaunchTarget & {
  /** True when the open must resolve the RO-Crate MCP launch first. */
  readonly wantsMcpServer: boolean
  /** True when the open may copy agent instruction files into the crate. */
  readonly wantsAgentFiles: boolean
}

/**
 * Selects the read-only history target before any MCP resolution or
 * instruction copying, and derives what the open still needs: only an
 * installed provider's new chat requires the MCP server and the crate
 * writes. `storedSessions` must be the provider+crate-scoped saved chats
 * sorted newest first (the order {@link NativeAgentService.listChatSessions}
 * returns).
 */
export function planNativeChatOpen(
  available: boolean | undefined,
  storedSessions: NativeChatSessionIndex[],
): NativeChatOpenPlan {
  const target = resolveNativeChatLaunchTarget(available, storedSessions)
  if (target.kind === 'stored-history') {
    return { ...target, wantsMcpServer: false, wantsAgentFiles: false }
  }
  return { ...target, wantsMcpServer: true, wantsAgentFiles: true }
}

/**
 * True when a provider has saved chats in the given crate, so its chat
 * entry stays reachable even though the entry point is not installed:
 * the stored transcripts are history RocKIT already owns. The scope map
 * is provider → set of crate paths (cwd) with stored chats.
 */
export function isStoredChatScopeReachable(
  storedChatCwds: ReadonlyMap<NativeAgentProvider, ReadonlySet<string>> | undefined,
  provider: NativeAgentProvider,
  cwd: string | undefined,
): boolean {
  if (!cwd) {
    return false
  }
  return storedChatCwds?.get(provider)?.has(cwd) === true
}
