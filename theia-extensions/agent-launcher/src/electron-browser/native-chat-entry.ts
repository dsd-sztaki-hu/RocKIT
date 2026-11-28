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
