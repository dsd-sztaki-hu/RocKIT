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
  looksLikeNativeAuthFailure,
} from '../common/native-agent-protocol'
import {
  Adapter,
  admitMessage,
  appendMessage,
  appendNoticeMessage,
  createMessage,
  id,
  nowIso,
  SessionRecord,
} from './native-agent-chat-model'
import { AcpAgentAdapter, AcpAgentLaunchConfig } from './acp-agent-adapter'
import {
  AcpLaunchProbeResult,
  probeAcpLaunchMcpSupport,
} from './acp-launch-probe'
import {
  DetectedAcpProviderLaunch,
  detectAcpProviderLaunch,
  detectAcpProviderStatuses,
  getAcpAcceptanceBlocker,
  getAcpProviderDescriptor,
  liveDetectionContext,
} from './acp-provider-registry'

type StoredNativeChatSession = NativeChatSessionIndex & {
  messages: NativeAgentMessage[]
  lastError?: string
  providerSessionId?: string
}

/**
 * Codex embedded chat on the shared ACP client. Process launch details are
 * provider configuration; all ACP message handling lives in
 * {@link AcpAgentAdapter}. RocKIT ships the ACP adapter JavaScript package
 * while the native Codex runtime comes from the user's installed `codex`
 * CLI (pinned through CODEX_PATH). Electron is used as Node in packaged
 * builds, so no system Node installation is needed for the adapter itself.
 */
export class CodexAcpAdapter extends AcpAgentAdapter {
  constructor(
    record: SessionRecord,
    publish: () => void,
    launchConfig: AcpAgentLaunchConfig = codexAcpLaunchConfig(),
  ) {
    super(launchConfig, record, publish)
  }
}

/** Builds a Codex ACP launch around an explicitly resolved Codex CLI path. */
function codexAcpLaunchConfigForPath(codexPath: string): AcpAgentLaunchConfig {
  const entryPoint = require.resolve('@agentclientprotocol/codex-acp/dist/index.js')
  const env: NodeJS.ProcessEnv = {
    INITIAL_AGENT_MODE: 'agent-full-access',
    CODEX_PATH: codexPath,
  }
  if (process.versions.electron) {
    env.ELECTRON_RUN_AS_NODE = '1'
  }
  const descriptor = getAcpProviderDescriptor('codex')
  return {
    command: process.execPath,
    args: [entryPoint],
    env,
    label: 'Codex ACP adapter',
    loginInstructions: descriptor.loginInstructions,
    // Explicit, not accidental: Codex starts in `agent-full-access` mode (a
    // value the shared client's auto-approving-mode detection does not
    // match), with Codex's own permission prompts still surfacing in the
    // chat. Its permission-mode handling therefore stays best-effort — a
    // mode switch is attempted when offered but never fails the session —
    // while every externally detected provider keeps the fail-closed default
    // (`require-manual`).
    manualApprovalPolicy: 'best-effort',
  }
}

export function codexAcpLaunchConfig(codexPath?: string): AcpAgentLaunchConfig {
  if (codexPath) {
    return codexAcpLaunchConfigForPath(codexPath)
  }
  const launch = detectAcpProviderLaunch('codex', liveDetectionContext())
  if (!launch) {
    const descriptor = getAcpProviderDescriptor('codex')
    throw new Error(`Codex is not available for embedded chat. ${descriptor.installHint}`)
  }
  return launch
}

@injectable()
export class NativeAgentServiceImpl implements NativeAgentServer {
  protected readonly onDidChangeSessionEmitter = new Emitter<NativeAgentSessionEvent>()
  readonly onDidChangeSession = this.onDidChangeSessionEmitter.event
  protected readonly sessions = new Map<string, SessionRecord>()
  /**
   * In-flight standard sign-ins per session id, so `sendMessage` can reject
   * prompts while an authorization is pending and parallel sign-in requests
   * share one run.
   */
  protected readonly pendingAuthentications = new Map<string, Promise<NativeAgentSession>>()
  protected client: NativeAgentClient | undefined
  protected readonly historyRoot = path.join(os.homedir(), '.rockit', 'native-chat-history')
  protected readonly sessionsRoot = path.join(this.historyRoot, 'sessions')
  protected readonly promptHistoryPath = path.join(this.historyRoot, 'prompt-history.json')
  /**
   * The single writer per stored chat id: stored id → live session id of the
   * one open record allowed to persist that chat. The backend is a
   * singleton, so two widgets (or windows) resuming one persisted chat both
   * reach this map; the first open reserves the slot synchronously — before
   * any async launch validation — and every later open of the same stored
   * chat is a clearly read-only follower with its own live identity. The
   * slot is released when the writer closes, when its chat is deleted or
   * cleared, on backend shutdown, and when a start that reserved it fails,
   * so it never leaks and a reopen after the writer closes always gets the
   * recent full transcript from disk.
   */
  protected readonly storedChatWriters = new Map<string, string>()

  setClient(client: NativeAgentClient | undefined): void {
    this.client = client
  }

  async listAcpProviders(): Promise<NativeAgentProviderStatus[]> {
    const statuses = await detectAcpProviderStatuses(this.detectionContext())
    return this.applyGeminiLaunchProbe(await this.applyPiLaunchProbe(statuses, false), false)
  }

  async refreshAcpProviders(): Promise<NativeAgentProviderStatus[]> {
    // Detection is a pure scan of the local machine; a fresh run is the
    // refresh, so installing or removing an agent changes availability.
    // Pi launches whose wire MCP advertisement gates embedded chat are
    // re-probed for real: a stock
    // build that only fails at the first prompt is never reported
    // available in the first place.
    const statuses = await detectAcpProviderStatuses(this.detectionContext())
    return this.applyGeminiLaunchProbe(await this.applyPiLaunchProbe(statuses, true), true)
  }

  protected geminiLaunchProbeCache:
    | { command: string; args: readonly string[]; result: AcpLaunchProbeResult }
    | undefined

  /** An installed Gemini CLI may predate --acp; verify initialize before offering chat. */
  protected async applyGeminiLaunchProbe(
    statuses: NativeAgentProviderStatus[],
    force: boolean,
  ): Promise<NativeAgentProviderStatus[]> {
    const launch = this.detectProviderLaunch('gemini')
    if (!launch) {
      return statuses
    }
    const cached = this.geminiLaunchProbeCache
    const matches = !force && cached?.command === launch.command &&
      cached.args.length === launch.args.length &&
      cached.args.every((arg, index) => arg === launch.args[index])
    const result = matches ? cached.result : await probeAcpLaunchMcpSupport(launch, {
      timeoutMs: 30000,
      requireMcpSupport: false,
    })
    this.geminiLaunchProbeCache = { command: launch.command, args: launch.args, result }
    if (result.supported) {
      return statuses
    }
    return statuses.map((status) => status.provider === 'gemini'
      ? {
          ...status,
          available: false,
          detail: `Gemini CLI was found but did not complete an ACP initialize handshake: ${result.reason}. ` +
            'Install an ACP-capable Gemini CLI, or use Antigravity for personal Google AI accounts.',
        }
      : status)
  }

  /**
   * Stores the probe result for the detected Pi entry point, so a later
   * availability listing of the exact same command and arguments is served
   * without a fresh spawn (the refresh path always re-probes first).
   */
  protected rememberPiLaunchProbe(
    launch: { command: string; args: readonly string[] },
    result: AcpLaunchProbeResult,
  ): AcpLaunchProbeResult {
    this.piLaunchProbeCache = { ...launch, result }
    return result
  }

  protected piLaunchProbeMatches(
    launch: { command: string; args: readonly string[] },
  ): AcpLaunchProbeResult | undefined {
    const cached = this.piLaunchProbeCache
    if (
      cached &&
      cached.command === launch.command &&
      cached.args.length === launch.args.length &&
      cached.args.every((arg, index) => arg === launch.args[index])
    ) {
      return cached.result
    }
    return undefined
  }

  /**
   * Genuine detection gating for Pi launches whose wire MCP advertisement
   * decides embedded chat (#27724): the detected
   * entry point is probed with a bounded negotiated initialize — no model
   * calls, prompts, sessions, or writes — and the availability report tells
   * the truth about the build. A stock build that accepts the ACP
   * `mcpServers` but never wires them to the agent is reported unavailable
   * here, instead of displayed as available and failing the first prompt.
   */
  protected async applyPiLaunchProbe(
    statuses: NativeAgentProviderStatus[],
    force: boolean,
  ): Promise<NativeAgentProviderStatus[]> {
    const launch = this.detectProviderLaunch('pi')
    if (!launch || !launch.requireSessionMcpServers) {
      return statuses
    }
    const cached = force ? undefined : this.piLaunchProbeMatches(launch)
    const result = cached ?? this.rememberPiLaunchProbe(launch, await probeAcpLaunchMcpSupport(launch))
    const descriptor = getAcpProviderDescriptor('pi')
    if (result.supported) {
      return statuses.map((status) =>
        status.provider === 'pi'
          ? {
              ...status,
              available: true,
              detail:
                `Detected ${launch.source === 'configured' ? 'configured ' : ''}entry point: ${launch.command}` +
                `${launch.args.length ? ` ${launch.args.join(' ')}` : ''}. ` +
                `Verified during detection: a bounded initialize probe negotiated ACP v${result.wireVersion} ` +
                'and the build advertises MCP server support on the wire (the stock pi-acp does not).',
            }
          : status,
      )
    }
    return statuses.map((status) =>
      status.provider === 'pi'
        ? {
            ...status,
            available: false,
            detail:
              `Entry point detected (${launch.command}` +
              `${launch.args.length ? ` ${launch.args.join(' ')}` : ''}), but embedded chat is ` +
              `disabled: ${descriptor.blocker ?? 'the detected build failed its wire validation.'} ` +
              `Detection probe: ${result.reason}.`,
          }
        : status,
    )
  }

  protected detectionContext() {
    return liveDetectionContext()
  }

  /** Cached probe of the Pi entry point (see {@link applyPiLaunchProbe}). */
  protected piLaunchProbeCache:
    | { command: string; args: readonly string[]; result: AcpLaunchProbeResult }
    | undefined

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
    const records = [...this.sessions.values()]
    // Revoke every record first — the same revoke-before-disposal rule as
    // close/delete/clear — so a callback fired during the synchronous
    // shutdown teardown finds no live record to persist or notify.
    this.sessions.clear()
    this.storedChatWriters.clear()
    for (const record of records) {
      try {
        if (record.adapter?.disposeForShutdown) {
          record.adapter.disposeForShutdown()
        } else {
          record.adapter?.dispose()
        }
      } catch {}
    }
  }

  async startSession(input: StartNativeAgentSessionInput): Promise<NativeAgentSession> {
    const stored = input.resumeSessionId ? this.readStoredSession(input.resumeSessionId) : undefined
    if (input.resumeSessionId && !stored) {
      // An explicit resume names a chat that no longer exists — deleted,
      // cleared, or its stored file went missing. It must never silently
      // open a new blank chat under the resume request (the history picker
      // would show an unrelated empty chat where the chosen transcript
      // should be), history-only opens included: the rejection happens
      // before any writer slot or live record exists, so nothing is left
      // behind and the caller keeps its currently open chat.
      throw new Error(
        `Chat ${input.resumeSessionId} no longer exists; it may have been deleted or cleared. ` +
          'Refresh the chat history and open one of the remaining chats, or start a new chat.',
      )
    }
    if (stored && (stored.provider !== input.provider || stored.cwd !== input.cwd)) {
      // Resumed chats stay scoped to their provider and crate: resuming a
      // stored transcript through another provider's launch (or in another
      // crate) would attach the wrong agent session and leak context across
      // crates, so the mismatch is rejected instead of silently mixed.
      throw new Error(
        `Chat ${stored.id} is a ${NATIVE_AGENT_PROVIDER_LABELS[stored.provider]} chat for ${stored.cwd} and cannot be resumed as a ${NATIVE_AGENT_PROVIDER_LABELS[input.provider]} chat for ${input.cwd}.`,
      )
    }
    // Every open gets its own live identity, resumed or not: two widgets
    // (or windows) opened on the same stored chat keep independent live
    // records, so one can never replace or close the other's backend
    // session. Persistence stays keyed by the stored identity, and only
    // the reserved single writer below ever persists.
    const liveId = id('session')
    const storedId = stored?.id ?? liveId
    const reservedWriter = this.storedChatWriters.get(storedId)
    if (reservedWriter !== undefined && reservedWriter !== liveId) {
      // Another live open already owns this stored chat's writer slot (the
      // reservation is synchronous and happens before any async launch
      // validation, so a concurrent start can never slip past it): this
      // open is a clearly read-only follower with its own live identity.
      // The transcript is re-read now — as late as possible — because the
      // writer may have persisted updates since this call began, so the
      // follower never opens on a stale snapshot.
      const fresh = this.readStoredSession(storedId) ?? stored!
      const session: NativeAgentSession = {
        id: liveId,
        storedChatId: storedId,
        provider: fresh.provider,
        cwd: fresh.cwd,
        status: 'ready',
        createdAt: fresh.createdAt,
        updatedAt: nowIso(),
        messages: fresh.messages ?? [],
        lastError: fresh.lastError,
        readOnly: true,
      }
      const reason =
        'This chat is already open in another RocKIT window and stays read-only here. ' +
        'Close it there and reopen this chat to continue it in this window.'
      const record: SessionRecord = {
        session,
        title: fresh.title,
        providerSessionId: fresh.providerSessionId,
        mcpServer: input.mcpServer,
        storedId,
        readOnlyReason: reason,
      }
      appendNoticeMessage(session, 'read-only', reason)
      this.sessions.set(liveId, record)
      this.notify(record)
      return session
    }
    // This open is the writer candidate: reserve the slot synchronously —
    // before the async launch validation below — so two concurrent opens
    // of the same stored chat can never both leave here as writers (each
    // persisting its own snapshot over the other's updates).
    this.storedChatWriters.set(storedId, liveId)
    let holdsWriterSlot = true
    const session: NativeAgentSession = stored
      ? {
          id: liveId,
          storedChatId: stored.id,
          provider: stored.provider,
          cwd: stored.cwd,
          status: 'ready',
          createdAt: stored.createdAt,
          updatedAt: nowIso(),
          messages: stored.messages ?? [],
          lastError: stored.lastError,
        }
      : {
          id: liveId,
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
      storedId,
    }
    try {
      if (input.historyOnly) {
        // An offline history widget never resolved the RO-Crate MCP
        // connection, and no send-capable session may exist without it:
        // the chat opens read-only even when the provider is installed,
        // and no adapter (no launch, no probe) is created for it at all.
        // The normal launcher open prepares MCP and starts send-capable
        // chats; this record only ever reads the stored transcript.
        const descriptor = getAcpProviderDescriptor(input.provider)
        const reason =
          'This chat stays read-only: it was opened without the RO-Crate MCP connection being ' +
          'prepared (for example, from saved history while its provider was unavailable). ' +
          `Open a new ${descriptor.label} chat from the RocKIT menu (Edit with ${descriptor.label} ` +
          '→ In RocKIT) to continue chatting with the RO-Crate tools.'
        session.readOnly = true
        record.readOnlyReason = reason
        appendNoticeMessage(session, 'read-only', reason)
        // Revocation check in every start path: a chat deleted or cleared
        // while this open was pending never comes back, not even as an
        // offline-history read-only view of its deleted transcript.
        if (this.storedChatWriters.get(storedId) !== liveId) {
          throw new Error(`Chat ${storedId} was deleted while it was opening.`)
        }
        this.releaseWriterSlot(storedId, liveId)
        holdsWriterSlot = false
      } else if (stored) {
        // A reopened chat stays readable even when its provider entry point
        // is no longer installed: the transcript is history RocKIT already
        // owns, so it opens read-only (sending explains what is missing)
        // instead of refusing to show it. New chats keep the installed-only
        // gate below. The read-only session is never presented as
        // send-capable and no adapter is created or started for it.
        try {
          record.adapter = await this.createAdapter(input.provider, record)
        } catch (error) {
          if (this.storedChatWriters.get(storedId) !== liveId) {
            // The stored chat was deleted or cleared while this reopen was
            // still starting: revocation wins over the read-only fallback,
            // so the deleted transcript is not returned as a session (the
            // check runs before this path releases its own reservation).
            throw new Error(`Chat ${storedId} was deleted while it was opening.`)
          }
          const message = error instanceof Error ? error.message : String(error)
          session.readOnly = true
          appendNoticeMessage(
            session,
            'read-only',
            `${message}\n\nThe saved chat stays readable; install the entry point and reopen the chat to continue it.`,
          )
          // A reopen that can never write must not hold the writer slot:
          // once the entry point is installed again, a later reopen
          // becomes the writer.
          this.releaseWriterSlot(storedId, liveId)
          holdsWriterSlot = false
        }
      } else {
        record.adapter = await this.createAdapter(input.provider, record)
      }
      if (
        holdsWriterSlot &&
        this.storedChatWriters.get(storedId) !== liveId
      ) {
        // The stored chat was deleted or cleared while this open was still
        // starting: the reservation was taken away, so this open must not
        // become a writer over a deleted chat.
        record.adapter?.dispose()
        throw new Error(`Chat ${storedId} was deleted while it was opening.`)
      }
    } catch (error) {
      this.releaseWriterSlot(storedId, liveId)
      throw error
    }
    if (stored) {
      // A rename by the stored id that arrived while this open was still
      // starting (adapter creation or launch validation pending) found no
      // live record to sync — this record registers only now — so without
      // adopting it here, the writer's first publish and its closing
      // persist would write the pre-rename snapshot title back over the
      // renamed stored chat. The rename is already persisted in the stored
      // file, and only renameChatSession writes that file while this start
      // holds the writer reservation, so the file's title is authoritative.
      const renamedWhileStarting = this.readStoredSession(storedId)?.title
      if (typeof renamedWhileStarting === 'string') {
        record.title = renamedWhileStarting
      }
    }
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

  /**
   * Releases the single-writer reservation for a stored chat, but only when
   * the given live session still owns it: closing or removing a read-only
   * follower must never release another open's writer slot.
   */
  protected releaseWriterSlot(storedId: string | undefined, liveId: string): void {
    if (storedId !== undefined && this.storedChatWriters.get(storedId) === liveId) {
      this.storedChatWriters.delete(storedId)
    }
  }

  /**
   * True when `record` is still the live record registered under its own
   * session id. Close, delete, and clear revoke a record — removing it
   * from the session map and releasing its writer slot — before disposing
   * its adapter, so an async callback that reports back afterwards (a
   * send rejection settling after close, a late turn completion, stderr
   * from a process that outlived the protocol close) finds itself revoked
   * and can neither persist nor notify.
   */
  protected isActiveRecord(record: SessionRecord): boolean {
    return this.sessions.get(record.session.id) === record
  }

  /**
   * True when `record` still owns its stored chat's single-writer slot.
   * Persistence is reserved to the registered writer: a record that lost
   * the slot (its chat was deleted or cleared while it was still live or
   * starting, or another open took the writer after it closed) must never
   * rewrite the stored transcript, whatever late callback still holds the
   * record.
   */
  protected recordOwnsWriterSlot(record: SessionRecord): boolean {
    return this.storedChatWriters.get(record.storedId ?? record.session.id) === record.session.id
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
    // `sessionId` may be a stored chat id (from the history listing) or a
    // live session id: every live record persisting to the stored chat is
    // disposed, so deleting an open chat ends all of its windows' records.
    // The stored identity is resolved first — a resumed chat's live id
    // names a record whose transcript lives under the stored id — so the
    // index entry and the transcript file removed are the chat's own,
    // never a nonexistent live-id file that leaves the stored JSON on disk
    // (reopenable and re-indexable) behind the deletion.
    const live = this.sessions.get(sessionId)
    const storedId = live?.storedId ?? sessionId
    for (const [liveId, record] of [...this.sessions]) {
      if (liveId === sessionId || (record.storedId ?? liveId) === storedId) {
        // Revoke before disposal, so the disposed adapter's late callbacks
        // can neither resurrect the deleted chat nor notify a gone session.
        this.sessions.delete(liveId)
        this.releaseWriterSlot(record.storedId ?? liveId, liveId)
        record.adapter?.dispose()
      }
    }
    // The stored chat itself is gone, so its writer name is free again even
    // when the writer was still starting (no live record to dispose above).
    this.storedChatWriters.delete(storedId)
    const index = this.readSessionIndex().filter((entry) => entry.id !== storedId)
    this.writeSessionIndex(index)
    try {
      fs.rmSync(this.sessionPath(storedId), { force: true })
    } catch {}
  }

  async clearChatSessions(input?: { cwd?: string; provider?: NativeAgentProvider }): Promise<number> {
    const index = this.readSessionIndex()
    const deleting = index.filter((entry) => this.matchesSessionFilter(entry, input))
    if (!deleting.length) {
      return 0
    }
    const deletingIds = new Set(deleting.map((entry) => entry.id))
    for (const [liveId, record] of [...this.sessions]) {
      if (deletingIds.has(record.storedId ?? liveId)) {
        // Revoke before disposal — same rule as delete — so a cleared chat
        // cannot be resurrected by a late callback of its disposed adapter.
        this.sessions.delete(liveId)
        this.releaseWriterSlot(record.storedId ?? liveId, liveId)
        record.adapter?.dispose()
      }
    }
    for (const storedId of deletingIds) {
      // Cleared stored chats free their writer names outright, covering a
      // writer that was still starting when the clear arrived, and their
      // transcript files are removed whether or not a live record held
      // them: a closed chat's stored JSON is history the user asked to
      // delete, so it must not survive on disk — reopenable through a
      // resume and re-indexed by the next write — just because no widget
      // had the chat open.
      this.storedChatWriters.delete(storedId)
      try {
        fs.rmSync(this.sessionPath(storedId), { force: true })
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
    // A live session id resolves to its stored chat; a stored id renames
    // itself (a chat that is not currently open).
    const live = this.sessions.get(sessionId)
    const storedId = live?.storedId ?? sessionId
    const stored = this.readStoredSession(storedId)
    if (!stored) {
      return undefined
    }
    stored.title = trimmed
    this.writeStoredSession(stored)
    // Every live record of the stored chat keeps its title in sync: the
    // session map is keyed by live ids, so a rename through the stored id
    // (the id the history listing shows) would otherwise leave the open
    // writer's record title stale — and the closing writer's sanctioned
    // final persist would write the old title back over the rename.
    for (const record of this.sessions.values()) {
      if (record.session.id === sessionId || record.storedId === storedId) {
        record.title = trimmed
      }
    }
    if (live) {
      live.title = trimmed
      if (!live.session.readOnly && this.recordOwnsWriterSlot(live)) {
        // A read-only live record never rewrites the stored chat from its
        // in-memory transcript; the rename itself was persisted above from
        // the stored session. The writer-slot check keeps the same rule as
        // `publish`: only the registered single writer rewrites the stored
        // chat, so a record that lost its slot cannot clobber the current
        // writer's transcript with its own snapshot.
        this.persistSession(live)
      }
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
    if (this.pendingAuthentications.has(input.sessionId)) {
      // No Send while a sign-in is pending: a prompt dispatched now would
      // race the in-flight authorization (the adapter serializes them, but
      // the chat must not even queue a prompt behind a sign-in the user
      // may still abandon).
      throw new Error(
        'Sign-in is still in progress. Wait for it to finish before sending a prompt.',
      )
    }
    if (!record.adapter) {
      // A read-only reopened chat (its provider entry point is not installed
      // anymore, another open owns the chat's single writer slot, or the
      // chat was opened without the RO-Crate MCP connection being prepared):
      // the transcript stays readable, and sending explains what is missing
      // instead of failing silently. The attempt is visible in the live
      // chat only — it is guarded before persistence, so the stored history
      // keeps the real conversation and never accumulates send attempts
      // that no agent ever saw.
      const descriptor = getAcpProviderDescriptor(record.session.provider)
      appendMessage(record.session, 'user', input.text)
      const message =
        record.readOnlyReason ??
        `${descriptor.label} is not available for embedded chat. ${descriptor.installHint}`
      appendMessage(record.session, 'error', message)
      record.session.lastError = message
      record.session.status = 'error'
      this.notify(record)
      return this.clone(record.session)
    }
    // Dispatch-time admission: the user's message is created with a stable
    // identity but enters the persisted transcript and the prompt history
    // only when the adapter reports the prompt on the agent's wire — its
    // synchronous point of no return. A prompt stopped before dispatch (a
    // stop during setup, a failed negotiation, a session setup failure, or
    // an initialize timeout) is therefore never persisted as a sent turn
    // and never replayed as restored context, in any interleaving; there is
    // no appended-then-removed state to get wrong.
    const userMessage = createMessage('user', input.text)
    const onDispatched = (): void => {
      admitMessage(record.session, userMessage)
      this.recordPrompt(record.session.provider, record.session.cwd, input.text)
      this.publish(record)
    }
    record.session.status = 'running'
    this.publish(record)
    try {
      await record.adapter.send(this.formatUserInput(input), onDispatched)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if ((error as { userStopped?: boolean } | undefined)?.userStopped === true) {
        // The user stopped the turn before the prompt was dispatched: the
        // agent never saw it, and dispatch-time admission already kept it
        // out of the transcript and prompt history. The stop itself is a
        // system note, not a failure. The session only returns to ready
        // when no later send took over the turn in the meantime.
        appendMessage(record.session, 'system', message)
        if (!record.adapter?.isBusy?.()) {
          record.session.status = 'ready'
        }
        this.publish(record)
        return this.clone(record.session)
      }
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

  async loadModelOptions(sessionId: string): Promise<NativeAgentSession> {
    const record = this.requireSession(sessionId)
    if (record.adapter?.loadModelOptions && record.session.status !== 'running') {
      try {
        await record.adapter.loadModelOptions()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!looksLikeNativeAuthFailure(message)) {
          throw error
        }
        // Model loading starts the ACP connection before the first prompt.
        // Surface an authentication failure in the chat immediately, using
        // the same session state and Sign in action as a failed send.
        const live = this.sessions.get(sessionId)
        if (live === record && live.session.status !== 'running') {
          const alreadyRecorded = (error as { alreadyRecorded?: boolean } | undefined)?.alreadyRecorded === true
          if (!alreadyRecorded && record.session.lastError !== message) {
            appendMessage(record.session, 'error', message)
          }
          record.session.lastError = message
          record.session.status = 'error'
          this.publish(record)
        }
      }
    }
    return this.clone(record.session)
  }

  async setModel(sessionId: string, modelId: string): Promise<NativeAgentSession> {
    const record = this.requireSession(sessionId)
    if (!record.adapter?.setModel || record.session.readOnly) {
      throw new Error('Model selection is unavailable for this chat.')
    }
    if (record.session.status === 'running') {
      throw new Error('Wait for the current response before changing models.')
    }
    await record.adapter.setModel(modelId)
    return this.clone(record.session)
  }

  async setEffort(sessionId: string, effortId: string): Promise<NativeAgentSession> {
    const record = this.requireSession(sessionId)
    if (!record.adapter?.setEffort || record.session.readOnly) {
      throw new Error('Reasoning level selection is unavailable for this chat.')
    }
    if (record.session.status === 'running') {
      throw new Error('Wait for the current response before changing reasoning levels.')
    }
    await record.adapter.setEffort(effortId)
    return this.clone(record.session)
  }

  async respondToPermission(
    sessionId: string,
    requestId: string,
    optionId?: string,
  ): Promise<NativeAgentSession | undefined> {
    const record = this.requireSession(sessionId)
    record.adapter?.respondToPermission?.(requestId, optionId)
    return this.clone(record.session)
  }

  async authenticate(sessionId: string): Promise<NativeAgentSession | undefined> {
    const record = this.requireSession(sessionId)
    if (!record.adapter?.authenticate) {
      throw new Error(
        `This chat does not support in-chat sign-in. ${NATIVE_AGENT_PROVIDER_LABELS[record.session.provider]} sign-in happens outside RocKIT.`,
      )
    }
    if (record.session.status === 'running' || record.adapter.isBusy?.()) {
      // A sign-in never races an active send or setup, in either call
      // order: a prompt between entry and dispatch (or a turn on the wire,
      // including one whose cancellation is still settling) owns the
      // connection, and the browser-driven sign-in flow must not interleave
      // with it. The mirrored gate in `sendMessage` covers the other order
      // while a sign-in is pending.
      throw new Error(
        'The native agent is still working on the previous message. Wait for the turn to finish before signing in.',
      )
    }
    // Parallel authorizations share one run, and the service remembers the
    // pending run per session so `sendMessage` can reject prompts while the
    // sign-in is still pending.
    const pending = this.pendingAuthentications.get(sessionId)
    if (pending) {
      return pending
    }
    const run = this.runAuthentication(record).finally(() => {
      this.pendingAuthentications.delete(sessionId)
    })
    this.pendingAuthentications.set(sessionId, run)
    return run
  }

  protected async runAuthentication(record: SessionRecord): Promise<NativeAgentSession> {
    // The error that offered the sign-in action. A successful sign-in
    // resolves exactly that error; a newer failure that replaced it in the
    // meantime (or a turn that took over the session) is never overwritten
    // by a stale completion.
    const errorAtStart = record.session.lastError
    try {
      await record.adapter!.authenticate!()
      if (
        record.session.status === 'error' &&
        record.session.lastError === errorAtStart &&
        !record.adapter?.isBusy?.()
      ) {
        // A successful sign-in resolves the credentials error that offered
        // the action: the chat returns to ready for the retried prompt.
        record.session.status = 'ready'
        record.session.lastError = undefined
        this.publish(record)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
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
    if (!record) {
      return
    }
    // Revoke before disposal: from here on, no callback this record's
    // adapter fires — during or after disposal — can persist or notify.
    this.sessions.delete(sessionId)
    // Closing the writer releases the stored chat's single-writer slot, so
    // a later reopen becomes the writer and reads the recent full
    // transcript from disk. Closing a read-only follower releases nothing
    // (the identity check keeps another open's slot intact).
    this.releaseWriterSlot(record.storedId ?? record.session.id, sessionId)
    record.adapter?.dispose()
    if (!record.session.readOnly) {
      // The stored chat keeps its real transcript: disposal just finalized
      // the live streaming state in memory (the adapter's dispose clears
      // the streaming flags), and that final snapshot is written once here
      // — the sanctioned last write of the closing writer, never a
      // post-close callback. A read-only follower never rewrote the stored
      // chat and keeps it that way.
      this.persistSession(record)
    }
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
    // The stored file keeps the stored identity (its filename and index
    // entry); the live session id is runtime state and never persisted.
    const index = this.toSessionIndex({
      id: record.storedId ?? record.session.id,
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
      // `pendingPermission` is runtime state and intentionally not stored.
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

  /**
   * Records a dispatched prompt for the provider+crate prompt history.
   * Called only from the dispatch admission (when the prompt is on the
   * agent's wire), so a prompt no agent ever saw is never offered as a
   * previously sent one.
   */
  protected recordPrompt(provider: NativeAgentProvider, cwd: string, text: string): boolean {
    const trimmed = text.trim()
    if (!trimmed) {
      return false
    }
    const entries = this.readPromptHistory()
    const latest = entries
      .filter((entry) => entry.provider === provider && entry.cwd === cwd)
      .sort((a, b) => b.sentAt.localeCompare(a.sentAt))[0]
    if (latest?.text === trimmed) {
      return false
    }
    const next = [
      { provider, cwd, text: trimmed, sentAt: nowIso() },
      ...entries,
    ].slice(0, 2000)
    this.writePromptHistory(next)
    return true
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

  protected async createAdapter(provider: NativeAgentProvider, record: SessionRecord): Promise<Adapter> {
    if (provider === 'codex') {
      const launch = await this.resolveProviderLaunch('codex')
      return new CodexAcpAdapter(record, () => this.publish(record), launch)
    }
    // Every provider, Claude included, launches its locally detected or
    // explicitly configured ACP entry point through the shared client.
    const launch = await this.resolveProviderLaunch(provider)
    return new AcpAgentAdapter(launch, record, () => this.publish(record))
  }

  /**
   * Resolves the exact launch configuration for a provider's locally
   * detected or explicitly configured ACP entry point. Availability is
   * never inferred from settings folders, and nothing is fetched or
   * installed at launch time. A provider that has not passed its live
   * acceptance checks is refused here too: the UI gate and the backend
   * enforce the same rule, so a blocked provider has no enabled embedded
   * chat entry even when its entry point is installed. Pi's detected ACP
   * entry point passes only when its wire MCP advertisement verifies, whether
   * it came from PATH or an explicit configuration. The launch is re-checked
   * here against the exact resolved command: an executable that changed
   * since detection (or a stock build pointed at after a refresh) is
   * refused before any chat exists, keeping the connect-time capability
   * guard as the in-session fallback diagnostic.
   */
  protected async resolveProviderLaunch(provider: NativeAgentProvider): Promise<AcpAgentLaunchConfig> {
    const launch = this.detectProviderLaunch(provider)
    if (!launch) {
      const descriptor = getAcpProviderDescriptor(provider)
      throw new Error(
        `${descriptor.label} is not available for embedded chat. ${descriptor.installHint}`,
      )
    }
    const blocker = getAcpAcceptanceBlocker(provider, launch)
    if (blocker && !(provider === 'pi' && launch.requireSessionMcpServers)) {
      const descriptor = getAcpProviderDescriptor(provider)
      throw new Error(
        `${descriptor.label} is not enabled for embedded chat: ${blocker}`,
      )
    }
    if (launch.requireSessionMcpServers) {
      // Safe recheck of the exact proven command: the same bounded
      // initialize probe detection ran, now at launch time, so the gate
      // cannot be bypassed by an executable that changed after the last
      // availability scan. No model calls, prompts, sessions, or writes.
      const result = await probeAcpLaunchMcpSupport(launch)
      if (!result.supported) {
        const descriptor = getAcpProviderDescriptor(provider)
        throw new Error(
          `${descriptor.label} is not enabled for embedded chat: the detected entry point did not verify as an MCP-forwarding build (${result.reason}). ` +
            (descriptor.blocker ?? ''),
        )
      }
    }
    if (provider === 'gemini') {
      const result = await probeAcpLaunchMcpSupport(launch, {
        timeoutMs: 30000,
        requireMcpSupport: false,
      })
      if (!result.supported) {
        throw new Error(
          `Gemini CLI did not complete an ACP initialize handshake: ${result.reason}. ` +
            'Install an ACP-capable Gemini CLI, or use Antigravity for personal Google AI accounts.',
        )
      }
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
    if (!this.isActiveRecord(record)) {
      // A revoked record (closed, deleted, cleared) never persists and
      // never notifies: its late callbacks must not resurrect a deleted
      // chat, overwrite the writer that took over, or fire events for a
      // session id no widget holds anymore.
      return
    }
    // A read-only chat never rewrites its stored history: the stored file is
    // the real conversation RocKIT keeps listing, while the live transcript
    // also carries the read-only note and guarded send attempts. The writer
    // slot is part of the same rule: only the registered single writer
    // persists the stored chat, so a record that lost the slot cannot
    // clobber the writer that owns it now.
    if (!record.session.readOnly && this.recordOwnsWriterSlot(record)) {
      this.persistSession(record)
    }
    this.notify(record)
  }

  /** Delivers the session to the client without touching stored history. */
  protected notify(record: SessionRecord): void {
    if (!this.isActiveRecord(record)) {
      return
    }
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
