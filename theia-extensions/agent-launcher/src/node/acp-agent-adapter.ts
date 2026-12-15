// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import type {
  NativeAgentMessage,
  NativeAgentMcpServer,
  NativeAgentPermissionOption,
} from '../common/native-agent-protocol'
import { isAcpProtocolFrame, looksLikeNativeAuthFailure } from '../common/native-agent-protocol'
import { JsonRpcChildProcess, JsonRpcMessage, JsonRpcResponseError } from './json-rpc-child-process'
import {
  Adapter,
  appendActivity,
  appendMessage,
  appendNoticeMessage,
  formatRestoredConversationContext,
  hasRestorableConversation,
  id,
  prettyJson,
  ROCKIT_AGENT_CONTEXT_PROMPT,
  SessionRecord,
} from './native-agent-chat-model'

/**
 * Shared ACP client behind RocKIT's embedded agent chat.
 *
 * One client speaks both wire versions. Per the ACP version negotiation
 * guide, the client sends a v2 `initialize` first. A v1-only peer answers
 * with `protocolVersion: 1` (or rejects the request); the client then opens a
 * fresh connection with the v1 `initialize` payload so the peer receives the
 * v1 client metadata and capabilities. Every connection speaks exactly the
 * version it negotiated.
 *
 * Provider differences are reduced to `AcpAgentLaunchConfig`: how to launch
 * the process and what to call it in diagnostics. Message handling, session
 * setup, resume fallback, cancellation, and teardown stay shared.
 */

export type AcpWireVersion = 1 | 2

export interface AcpAgentLaunchConfig {
  /** Absolute path of the agent executable. */
  readonly command: string
  readonly args: readonly string[]
  /** Extra environment merged over the backend environment. */
  readonly env?: NodeJS.ProcessEnv
  /**
   * Working directory for the agent process itself. Defaults to the crate
   * directory; providers whose entry point must start from somewhere else
   * (for example the DeepSeek Harness checkout) set this explicitly so the
   * process cwd stays distinct from the crate cwd sent in session setup.
   */
  readonly processCwd?: string
  /** Label used in user-facing diagnostics, e.g. `Codex ACP adapter`. */
  readonly label: string
  /**
   * Provider-specific sign-in instructions appended to authentication
   * failures so they stay actionable.
   */
  readonly loginInstructions?: string
  /**
   * How strictly a session that starts in (or resumes into) an
   * auto-approving permission mode (auto/bypass/yolo) must be switched to
   * its manual choice before RocKIT sends any prompt:
   *
   * - `require-manual` (the default): a mode that cannot be transitioned
   *   fails session setup with an actionable error. RocKIT never sends
   *   prompts to an agent that approves work on its own.
   * - `best-effort`: the switch is attempted, but a session that keeps
   *   auto-approving still runs. Reserved for launches whose permission
   *   mode RocKIT itself picked (the bundled Codex adapter), never for
   *   externally detected providers.
   *
   * Agents that advertise no permission-mode state keep their ordinary
   * defaults under both policies: RocKIT does not pretend it can force an
   * agent without a mode surface to be safe.
   */
  readonly manualApprovalPolicy?: 'require-manual' | 'best-effort'
  /**
   * Mode values this launch has verified to auto-approve work on their
   * own, beyond the shared auto/bypass/yolo value detection. ZCode's
   * `guarded` is yolo semantics plus a one-time approval on
   * AST-recognized dangerous shell commands, and its `edit` auto-allows
   * file edits (the official CLI's own permission checker: "Yolo mode
   * bypasses permission prompts", "Edit mode allows file edit tools"), so
   * a session that starts in — or resumes into — one of them is treated
   * exactly like yolo: switched to the manual choice or refused.
   */
  readonly autoApprovingModeValues?: readonly string[]
  /**
   * The manual permission-mode values this launch has verified to ask
   * before acting, in switch preference order — ZCode's `build`, the
   * low-privilege default verified live to surface real permission
   * requests. When set, the switch accepts only a value from this list
   * that the peer actually offers; a vocabulary without any of them fails
   * closed instead of falling back to name heuristics, because the launch
   * has already stated what manual means for this provider.
   */
  readonly manualModeValues?: readonly string[]
  /**
   * Mode values this launch has verified to be safe for a session to
   * already run in — asking before acting like the manual choices, or not
   * acting at all — so a session reporting one of them is preserved
   * instead of switched. ZCode's `plan` is read-only planning, more
   * restrictive than its verified manual `build`: a plan session keeps
   * running untouched. These values are never switch targets: an
   * unconfirmed session is switched to a verified manual mode (or
   * refused), never to a passive one.
   */
  readonly safeModeValues?: readonly string[]
  /**
   * Instructions surfaced when the agent reports the workspace is not
   * trusted. Gemini CLI, for example, runs untrusted folders in a
   * restricted mode that skips crate-local settings, commands, hooks, and
   * the stdio MCP servers passed in ACP session setup. RocKIT never grants
   * workspace trust itself — no environment injection, no writes to the
   * agent's trust store — so the hint tells the user how to grant it with
   * the agent's own mechanism.
   */
  readonly workspaceTrustHint?: string
  /**
   * True for providers whose embedded chat depends on the MCP servers
   * passed in ACP session setup actually reaching the agent. The shared
   * client then requires the negotiated peer to advertise MCP server
   * support on the wire and fails session setup — before any prompt — when
   * it does not.
   *
   * Pi is the case (#27724): the stock npm `pi-acp` accepts the ACP
   * `mcpServers` and silently never wires them to the agent, advertising
   * `mcpCapabilities.http: false`, while the verified MCP-forwarding builds
   * (the pi-acp PR #164 port) advertise `http: true` because they mount
   * both stdio and HTTP servers on the pi process. The advertisement is
   * the agent's own wire statement, so the check fails closed against any
   * build that does not declare it.
   */
  readonly requireSessionMcpServers?: boolean
}

/** How long to wait for the peer's `session/close` response before killing it. */
const ACP_CLOSE_TIMEOUT_MS = 2000
/** How long cancellation waits for the agent's acknowledgement. */
const ACP_CANCEL_ACK_TIMEOUT_MS = 5000
/** How long a single `initialize` request may stay unanswered. */
const ACP_INITIALIZE_TIMEOUT_MS = 30000
/** How long session setup may stay unanswered. */
const ACP_SESSION_SETUP_TIMEOUT_MS = 60000
/**
 * How long the standard ACP sign-in request may stay unanswered. Browser
 * flows take minutes, so the bound is generous; it only exists so a
 * forgotten sign-in page cannot hang the chat forever.
 */
const ACP_AUTHENTICATE_TIMEOUT_MS = 10 * 60 * 1000
/** Fallback key for v1 message chunks that carry no `messageId`. */
const UNKEYED_MESSAGE_KEY = 'unkeyed'

export const ACP_CLIENT_INFO = { name: 'rockit', title: 'RocKIT', version: '1.1.0' } as const

export const ACP_V2_INITIALIZE_PARAMS = {
  protocolVersion: 2,
  capabilities: {},
  info: { ...ACP_CLIENT_INFO },
}

export const ACP_V1_INITIALIZE_PARAMS = {
  protocolVersion: 1,
  clientCapabilities: {},
  clientInfo: { ...ACP_CLIENT_INFO },
}

/** An error whose text was already appended to the chat session. */
function recordedError(message: string): Error {
  const error = new Error(message)
  ;(error as Error & { alreadyRecorded?: boolean }).alreadyRecorded = true
  return error
}

/**
 * An error reporting that the user stopped the turn before the prompt was
 * dispatched. The service records it as a system note (not a failure) and
 * keeps the session usable for the next prompt.
 */
function userStoppedError(message: string): Error {
  const error = new Error(message)
  ;(error as Error & { userStopped?: boolean }).userStopped = true
  return error
}

/** True when an error text (or negotiated error name) is about credentials. */
function looksLikeAuthFailure(message: string, errorName?: unknown): boolean {
  if (typeof errorName === 'string' && /auth/i.test(errorName)) {
    return true
  }
  return looksLikeNativeAuthFailure(message)
}

/**
 * The negotiated wire's own statement that ACP session `mcpServers` reach the
 * agent. Shared by the shared client's connect-time guard
 * (`assertRequiredSessionMcpSupport`) and the launch probe
 * (`probeAcpLaunchMcpSupport`), so the preflight and the runtime
 * discriminator can never disagree.
 *
 * Version-aware by necessity:
 *
 * - v2 agents advertise transports through `capabilities.session.mcp`
 *   (present objects). RocKIT's RO-Crate MCP proxy is a stdio server, so a
 *   v2 peer that only mounts HTTP servers (`mcp.http` without `mcp.stdio`)
 *   cannot receive it: the v2 discriminator requires stdio specifically.
 * - v1 agents advertise booleans through `agentCapabilities.mcpCapabilities`.
 *   The v1 discriminator stays `http: true` — pinned to the known
 *   MCP-forwarding pi-acp builds (the stock adapter advertises `http: false`
 *   while accepting and dropping the servers); it is an honest build
 *   discriminator for v1, not a proof of stdio forwarding by itself, and the
 *   live MCP round trip remains the actual acceptance proof.
 */
export function advertisesSessionMcpSupport(
  initialized: Record<string, any>,
  wireVersion: AcpWireVersion,
): boolean {
  const capabilities =
    (wireVersion === 2 ? initialized.capabilities : initialized.agentCapabilities) ?? {}
  return wireVersion === 2
    ? Boolean(capabilities?.session?.mcp?.stdio)
    : capabilities?.mcpCapabilities?.http === true
}

/**
 * True when a failed v2 `initialize` answer is a protocol-version rejection
 * (the only negotiation result that justifies a fresh v1 connection). Other
 * peer answers — internal errors, unknown methods — say nothing about the
 * wire version, so the v1 retry must not duplicate or mask them.
 */
export function isProtocolVersionRejection(error: JsonRpcResponseError): boolean {
  if (error.code === -32022) {
    return true
  }
  return /protocol\s*version|unsupported protocol|version negotiation|supported (ACP )?version/i.test(
    error.message,
  )
}

/**
 * Matches agent output that reports the workspace was not trusted: Gemini
 * CLI, for example, logs "Skipping project agents due to untrusted folder"
 * and "Project hooks disabled because the folder is not trusted" while it
 * silently skips the MCP servers passed in session setup, and newer
 * releases exit with FatalUntrustedWorkspaceError ("not running in a
 * trusted directory").
 */
const WORKSPACE_TRUST_REFUSAL_PATTERN =
  /(untrusted (workspace|folder|directory)|folder is not trusted|not running in a trusted|folder trust|trustedFolders|FatalUntrustedWorkspaceError)/i

export class AcpAgentAdapter implements Adapter {
  /** Test seam: bounded waits, overridable to keep tests fast. */
  protected static initializeTimeoutMs = ACP_INITIALIZE_TIMEOUT_MS
  protected static sessionSetupTimeoutMs = ACP_SESSION_SETUP_TIMEOUT_MS
  protected static cancelAckTimeoutMs = ACP_CANCEL_ACK_TIMEOUT_MS

  protected rpc: JsonRpcChildProcess | undefined
  protected wireVersion: AcpWireVersion | undefined
  /** The negotiated `initialize` result, kept for capability predicates. */
  protected initializedResult: Record<string, any> | undefined
  protected agentCapabilities: Record<string, any> | undefined
  /** Sign-in methods the negotiated peer advertised (`initialize` result). */
  protected authMethods: Array<Record<string, any>> = []
  /** Set when the user closed the chat; never re-armed. */
  protected closed = false
  /** True while a connection is being negotiated or a session set up. */
  protected starting = false
  /**
   * In-flight `ensureStarted`: concurrent sends await the same promise, so a
   * send that follows a stop during startup can never bypass the pending
   * setup and dispatch on a half-started connection.
   */
  protected startingPromise: Promise<void> | undefined
  /** In-flight standard sign-in (the `authenticate` path). */
  protected authenticatePromise: Promise<void> | undefined
  /**
   * Serializes connection setup, session setup, and the standard sign-in:
   * at most one of them runs at a time, so an in-chat sign-in can never
   * race a prompt's negotiation or session setup on the same connection,
   * and a prompt never dispatches while a sign-in is pending. Sends and
   * sign-ins queued behind the running operation wait for it; they do not
   * interleave.
   */
  protected exclusiveChain: Promise<unknown> = Promise.resolve()
  /** In-flight negotiation without session setup (the sign-in path). */
  protected negotiationPromise: Promise<void> | undefined
  /** True once the current connection has a set-up session. */
  protected sessionReady = false
  /**
   * The send currently between entry and prompt dispatch. `cancel()` marks
   * it so the prompt is never dispatched after a stop; each send carries its
   * own token, so a later send is never stopped by an earlier stop.
   */
  protected activeSend: { cancelled: boolean } | undefined
  protected restoredContextPending: boolean
  /**
   * The stable transcript snapshot the armed fallback restores: captured by
   * identity when the fallback is armed, never re-derived by slicing the
   * live message list. A prompt stopped before dispatch therefore can never
   * be replayed as restored context on the retry.
   */
  protected restoredContextMessages: NativeAgentMessage[] = []
  /**
   * Armed until the negotiated peer is known to support the ACP system
   * prompt. When the peer does not, the RocKIT workspace context rides along
   * with the first prompt as an assistant-audience content block, separate
   * from the text shown as the user's message.
   */
  protected rockitContextPending = true
  protected readonly assistantMessages = new Map<string, NativeAgentMessage>()
  protected readonly toolMessages = new Map<string, NativeAgentMessage>()
  protected readonly toolStates = new Map<string, Record<string, unknown>>()
  protected pendingCancel: (() => void) | undefined
  /**
   * A permission request from the agent awaiting the user's answer. The
   * wire id is kept separately (typed as the peer sent it) so the answer
   * goes back on the same connection-local id, while the UI answers by the
   * RocKIT-generated globally unique token — the two must never be
   * conflated, because wire ids are only unique per connection.
   */
  protected pendingPermission: {
    id: string | number
    token: string
    options: NativeAgentPermissionOption[]
  } | undefined
  protected turnActive = false
  /** Last runtime death message (launch failure or process exit). */
  protected runtimeFailure: string | undefined
  /** Set once a workspace-trust refusal was reported to the user. */
  protected trustRefusalReported = false

  constructor(
    protected readonly launchConfig: AcpAgentLaunchConfig,
    protected readonly record: SessionRecord,
    protected readonly publish: () => void,
  ) {
    if (hasRestorableConversation(record.session.messages) && !record.providerSessionId) {
      this.restoredContextPending = true
      this.restoredContextMessages = [...record.session.messages]
    }
  }

  get negotiatedVersion(): AcpWireVersion | undefined {
    return this.wireVersion
  }

  async loadModelOptions(): Promise<void> {
    if (!this.closed && !this.turnActive) {
      await this.ensureStarted()
    }
  }

  async setModel(modelId: string): Promise<void> {
    if (this.closed || this.turnActive || this.activeSend) {
      throw new Error('Wait for the current response before changing models.')
    }
    await this.ensureStarted()
    await this.runExclusive(async () => {
      if (this.closed || this.turnActive || this.activeSend || !this.rpc || !this.sessionReady) {
        throw new Error('Wait for the current response before changing models.')
      }
      const model = this.record.session.model
      if (!model || !model.options.some((option) => option.value === modelId)) {
        throw new Error('The selected model is no longer offered by this agent.')
      }
      if (model.setModelMethod === 'session/set_model') {
        await this.rpc.request('session/set_model', {
          sessionId: this.record.providerSessionId,
          modelId,
        }, { timeoutMs: AcpAgentAdapter.sessionSetupTimeoutMs })
        this.record.session.model = { ...model, currentValue: modelId }
        this.publish()
        return
      }
      const response = (await this.rpc!.request(
        'session/set_config_option',
        {
          sessionId: this.record.providerSessionId,
          configId: model.configId,
          value: modelId,
          ...(this.wireVersion === 2 ? { type: 'id' } : {}),
        },
        { timeoutMs: AcpAgentAdapter.sessionSetupTimeoutMs },
      )) as Record<string, any> | undefined
      this.updateModelOptions(response?.configOptions)
      if (this.record.session.model?.currentValue !== modelId) {
        throw new Error('The agent did not confirm the requested model.')
      }
    })
  }

  async setEffort(effortId: string): Promise<void> {
    if (this.closed || this.turnActive || this.activeSend) {
      throw new Error('Wait for the current response before changing reasoning levels.')
    }
    await this.ensureStarted()
    await this.runExclusive(async () => {
      const effort = this.record.session.effort
      if (!this.rpc || !this.sessionReady || !effort?.options.some((option) => option.value === effortId)) {
        throw new Error('The selected reasoning level is no longer offered by this agent.')
      }
      const response = (await this.rpc.request('session/set_config_option', {
        sessionId: this.record.providerSessionId,
        configId: effort.configId,
        value: effortId,
        ...(this.wireVersion === 2 ? { type: 'id' } : {}),
      }, { timeoutMs: AcpAgentAdapter.sessionSetupTimeoutMs })) as Record<string, any> | undefined
      this.updateModelOptions(response?.configOptions)
      if (this.record.session.effort?.currentValue !== effortId) {
        throw new Error('The agent did not confirm the requested reasoning level.')
      }
    })
  }

  protected updateModelOptions(configOptions: unknown): void {
    if (!Array.isArray(configOptions)) {
      return
    }
    const option = configOptions.find((entry) =>
      entry && (entry.category === 'model' || entry.configId === 'model' || entry.id === 'model'),
    )
    const effortOption = configOptions.find((entry) =>
      entry && (entry.category === 'thought_level' || entry.category === 'reasoning' ||
        entry.configId === 'effort' || entry.id === 'effort'),
    )
    const flatten = (entries: any[]): Array<{ value: string; name: string; description?: string }> =>
      entries.flatMap((entry) => Array.isArray(entry?.options)
        ? flatten(entry.options)
        : typeof (entry?.value ?? entry?.id) === 'string'
          ? [{ value: String(entry.value ?? entry.id), name: String(entry.name ?? entry.value ?? entry.id),
            description: typeof entry.description === 'string' ? entry.description : undefined }]
          : [])
    let changed = false
    if (option && Array.isArray(option.options)) {
      const rawOptions = flatten(option.options)
      const defaultOption = rawOptions.find((entry) => entry.value === 'default')
      const hint = defaultOption?.description?.trim().toLowerCase()
      const matching = hint ? rawOptions.filter((entry) => entry.value !== 'default' &&
        (entry.value.toLowerCase() === hint || entry.name.toLowerCase() === hint ||
          entry.name.toLowerCase().startsWith(`${hint} `))) : []
      const resolvedDefault = matching.length === 1 ? matching[0] : undefined
      const current = String(option.currentValue ?? option.current ?? '')
      const options = (resolvedDefault ? rawOptions.filter((entry) => entry.value !== 'default') : rawOptions)
        .map(({ value, name }) => ({ value, name }))
      this.record.session.model = options.length ? {
        configId: String(option.configId ?? option.id ?? 'model'),
        currentValue: current === 'default' && resolvedDefault ? resolvedDefault.value : current,
        options,
      } : undefined
      changed = true
    }
    if (effortOption && Array.isArray(effortOption.options)) {
      const rawOptions = flatten(effortOption.options)
      const currentModel = String(option?.currentValue ?? option?.current ?? '')
      const modelEntry = Array.isArray(option?.options)
        ? option.options.find((entry: any) => String(entry?.value ?? entry?.id) === currentModel)
        : undefined
      const recommended = effortOption?._meta?.jetbrains?.air?.recommendedValue ??
        modelEntry?._meta?.jetbrains?.air?.reasoningEfforts?.recommended
      const defaultEntry = rawOptions.find((entry) => entry.value === 'default')
      const hint = defaultEntry?.description?.trim().toLowerCase()
      // Claude ACP recommends medium when offered, otherwise the first supported level.
      // Its older/default-mode response can omit that recommendation from metadata.
      const concrete = rawOptions.find((entry) => entry.value !== 'default' &&
        (entry.value === recommended || (hint && (entry.value.toLowerCase() === hint || entry.name.toLowerCase() === hint)))) ??
        (this.record.session.provider === 'claude' && !recommended && !hint
          ? rawOptions.find((entry) => entry.value === 'medium') ?? rawOptions.find((entry) => entry.value !== 'default')
          : undefined)
      const options = rawOptions
        .filter((entry) => !concrete || entry.value !== 'default')
        .map(({ value, name }) => ({ value, name: value === 'xhigh' ? 'Extra High' : name }))
      this.record.session.effort = options.length ? {
        configId: String(effortOption.configId ?? effortOption.id ?? 'effort'),
        currentValue: String(effortOption.currentValue ?? effortOption.current ?? '') === 'default' && concrete
          ? concrete.value
          : String(effortOption.currentValue ?? effortOption.current ?? ''),
        options,
      } : undefined
      changed = true
    }
    if (changed) this.publish()
  }

  protected updateSessionModel(state: Record<string, any> | undefined): void {
    if (!state) return
    const configOptions = state.configOptions
    if (Array.isArray(configOptions) && configOptions.some((entry) =>
      entry && (entry.category === 'model' || entry.configId === 'model' || entry.id === 'model'))) {
      this.updateModelOptions(configOptions)
      return
    }
    const models = state.models
    if (!models || !Array.isArray(models.availableModels)) return
    const options = models.availableModels.flatMap((entry: any) =>
      typeof entry?.modelId === 'string'
        ? [{ value: entry.modelId, name: String(entry.name ?? entry.modelId) }]
        : [])
    this.record.session.model = options.length ? {
      configId: 'model',
      currentValue: String(models.currentModelId ?? ''),
      options,
      setModelMethod: 'session/set_model',
    } : undefined
    this.publish()
  }

  async send(text: string, onDispatched?: () => void): Promise<void> {
    if (this.turnActive) {
      // Backstop for the cancel-during-startup race: the service gate can
      // accept a new prompt while a later send already owns the turn.
      throw new Error('The native agent is still working on the previous message.')
    }
    // One cancellation token per send: a stop that arrives before this send's
    // prompt is dispatched prevents the dispatch, without affecting any
    // later send.
    const send = { cancelled: false }
    this.activeSend = send
    let promptDispatched = false
    try {
      try {
        await this.ensureStarted()
      } catch (error) {
        if (send.cancelled || this.closed) {
          // The user stopped the turn while the agent was still starting,
          // and the startup then failed (a late initialize rejection, a
          // timeout, a process death): the stop owns the outcome. The send
          // finishes intentionally stopped — never overwritten with the
          // startup error — and the retry surfaces the real failure itself,
          // because the failed connection was released and a fresh
          // negotiation runs then.
          throw userStoppedError(
            `The prompt was not sent: the turn was stopped while the ${this.launchConfig.label} was starting.`,
          )
        }
        throw error
      }
      if (send.cancelled || this.closed) {
        // The user stopped the turn while the agent was still starting: the
        // prompt must not reach the agent, and the restored-transcript and
        // workspace-context flags must stay armed for the retry.
        throw userStoppedError(
          `The prompt was not sent: the turn was stopped while the ${this.launchConfig.label} was starting.`,
        )
      }
      let inputText = text
      if (this.restoredContextPending) {
        // The transcript fallback is consumed by this prompt: the earlier
        // transcript rides along as context and the user is told, once,
        // that a new agent session carries it. The fallback is built from
        // the stable snapshot captured when it was armed — never from the
        // live message list, whose tail may have changed (setup activity,
        // a stopped send, a newer turn) — and the armed flag is the
        // duplicate guard: retries and reconnects never repeat it.
        inputText = formatRestoredConversationContext(this.restoredContextMessages, text)
        this.announceTranscriptFallback()
      }
      this.restoredContextPending = false
      this.restoredContextMessages = []
      const prompt: Array<Record<string, unknown>> = []
      if (this.rockitContextPending) {
        this.rockitContextPending = false
        prompt.push({
          type: 'text',
          text: ROCKIT_AGENT_CONTEXT_PROMPT,
          annotations: { audience: ['assistant'] },
        })
      }
      prompt.push({ type: 'text', text: inputText })
      this.turnActive = true
      let request: Promise<unknown>
      try {
        request = this.rpc!.request('session/prompt', {
          sessionId: this.record.providerSessionId,
          prompt,
        })
      } catch (error) {
        // The request never left the client, so nothing was dispatched.
        this.turnActive = false
        throw error
      }
      promptDispatched = true
      // Keep the in-flight request supervised even if the admission
      // callback throws: an unsupervised later rejection (peer error,
      // timeout, dispose) would crash the backend.
      request.catch(() => undefined)
      // Synchronous point of no return: `rpc.request` wrote the prompt to
      // the agent's stdin before returning, so the turn is on the wire
      // exactly now. The dispatch admission runs here — after the write
      // and before any await — so the caller's transcript and prompt
      // history record the turn precisely when the agent received it.
      onDispatched?.()
      const result = await request
      // ACP v1 answers `session/prompt` when the turn ends, carrying the
      // stop reason. ACP v2 answers once the user message is inserted and
      // reports completion through `state_update` notifications instead.
      if (this.wireVersion === 1) {
        this.completeTurn((result as { stopReason?: string } | undefined)?.stopReason)
      }
    } catch (error) {
      this.turnActive = false
      if (!promptDispatched) {
        // Startup and pre-dispatch failures (launch errors, negotiation
        // results, session setup errors, a stop before dispatch) keep
        // their own already-actionable message.
        throw error
      }
      // A runtime death already recorded itself in the chat; do not duplicate.
      if (this.runtimeFailure) {
        throw recordedError(this.describeRuntimeFailure())
      }
      // A dispatched turn that failed without killing the process — a
      // session/prompt RPC error or timeout on a still-live connection —
      // finalizes its streamed rows and resets the per-connection stream
      // state (the fresh-connection reset lives in `launchRpc`): the dead
      // turn's partial row stays in the transcript as its record, and a
      // retry on the SAME connection gets its own rows instead of
      // appending onto them (v1 unkeyed chunks and reused ids would
      // otherwise concatenate the turns).
      this.finalizeFailedTurnRows()
      if ((error as { userStopped?: boolean } | undefined)?.userStopped === true) {
        throw error
      }
      if (error instanceof JsonRpcResponseError) {
        const data = error.data as { errorName?: unknown } | undefined
        throw new Error(this.decorateAuthError(error.message, data?.errorName))
      }
      throw error
    } finally {
      if (this.activeSend === send) {
        this.activeSend = undefined
      }
    }
  }

  async cancel(): Promise<boolean> {
    if (this.rpc && this.record.providerSessionId && this.turnActive) {
      // A permission request cannot outlive the turn it belongs to: the
      // agent is told the request is cancelled before the turn stops.
      this.declinePendingPermission()
      const completion = new Promise<boolean>((resolve) => {
        this.pendingCancel = () => resolve(true)
        // Bounded wait: an agent that never acknowledges cancellation must not
        // block the chat indefinitely. `false` tells the caller the peer is
        // still working on the turn.
        const timer = setTimeout(() => resolve(false), AcpAgentAdapter.cancelAckTimeoutMs)
        if (typeof timer.unref === 'function') {
          timer.unref()
        }
      })
      this.rpc.notify('session/cancel', { sessionId: this.record.providerSessionId })
      return completion
    }
    // No turn is running on the wire. A send that has not dispatched its
    // prompt yet (initialize or session setup still pending) is stopped
    // before the dispatch; anything else is already at rest.
    if (this.activeSend) {
      this.activeSend.cancelled = true
    }
    return true
  }

  /**
   * True while a turn is running on the wire or a prompt is between entry
   * and dispatch: the session is not at rest.
   */
  isBusy(): boolean {
    return this.turnActive || this.activeSend !== undefined
  }

  /**
   * Runs the agent's standard ACP sign-in: the negotiated wire version's
   * authentication request (`auth/login` on v2, `authenticate` on v1) with
   * one agent-side method the peer advertised. Only browser-driven methods
   * are chosen — methods that would hand RocKIT a credential (API keys,
   * tokens) are skipped, so no secret ever passes through RocKIT. The
   * bundled Codex adapter, for example, opens the ChatGPT sign-in page
   * itself, which works on a fresh installation without a standalone CLI.
   *
   * Serialized with startup: while a sign-in is pending, no prompt dispatch
   * or session setup runs on this adapter (see `runExclusive`).
   */
  async authenticate(): Promise<void> {
    this.assertOpen()
    if (this.isBusy()) {
      // A sign-in never races an active send or setup on this adapter: a
      // prompt between entry and dispatch (or a turn on the wire) owns the
      // connection, and the browser-driven sign-in flow would interleave
      // with it. The service gate rejects this earlier for the chat; this
      // is the same rule for direct adapter callers.
      throw new Error(
        'The native agent is still working on the previous message. Wait for the turn to finish before signing in.',
      )
    }
    // Concurrent sign-ins share one run; the shared startup serialization
    // (see `runExclusive`) keeps the sign-in from ever racing a prompt's
    // negotiation or session setup.
    if (!this.authenticatePromise) {
      this.authenticatePromise = this.runExclusive(() => this.runAuthenticate()).finally(() => {
        this.authenticatePromise = undefined
      })
    }
    return this.authenticatePromise
  }

  protected async runAuthenticate(): Promise<void> {
    this.assertOpen()
    this.starting = true
    try {
      await this.ensureNegotiated()
      this.assertOpen()
      const method = this.pickSignInMethod()
      if (!method) {
        throw new Error(
          `The ${this.launchConfig.label} advertises no in-chat sign-in method.` +
            (this.launchConfig.loginInstructions
              ? `\n\n${this.launchConfig.loginInstructions}`
              : ''),
        )
      }
      appendActivity(this.record.session, `Sign-in started: ${method.name}`, 'Sign-in', {
        methodId: method.methodId,
      })
      this.publish()
      // v2 renamed the request: `auth/login` on v2, `authenticate` on v1.
      // The parameters are the same on both wire versions.
      const requestMethod = this.wireVersion === 2 ? 'auth/login' : 'authenticate'
      await this.rpc!.request(
        requestMethod,
        { methodId: method.methodId },
        { timeoutMs: ACP_AUTHENTICATE_TIMEOUT_MS },
      )
      appendMessage(
        this.record.session,
        'system',
        `Signed in to ${this.launchConfig.label} (${method.name}). Retry your prompt to continue.`,
      )
      this.publish()
    } catch (error) {
      if (this.runtimeFailure) {
        throw recordedError(this.describeRuntimeFailure())
      }
      if (error instanceof JsonRpcResponseError) {
        const data = error.data as { errorName?: unknown } | undefined
        throw new Error(this.decorateAuthError(error.message, data?.errorName))
      }
      throw error
    } finally {
      this.starting = false
    }
  }

  /**
   * Picks the sign-in method for {@link authenticate}: agent-side methods
   * only (terminal methods need an interactive terminal RocKIT does not
   * own), never one that would route a credential through RocKIT, and
   * browser-driven ones preferred.
   */
  protected pickSignInMethod(): { methodId: string; name: string } | undefined {
    const agentMethods = this.authMethods
      .map((method) => ({
        methodId: typeof method?.methodId === 'string' ? method.methodId : method?.id,
        name: typeof method?.name === 'string' ? method.name : '',
        type: typeof method?.type === 'string' ? method.type : 'agent',
        description: typeof method?.description === 'string' ? method.description : '',
      }))
      .filter(
        (method): method is { methodId: string; name: string; type: string; description: string } =>
          typeof method.methodId === 'string' && method.methodId !== '',
      )
      .filter((method) => method.type !== 'terminal')
      .filter(
        (method) =>
          !/api[_ -]?key|secret|token|password/i.test(`${method.methodId} ${method.name}`),
      )
    const preferred =
      agentMethods.find((method) =>
        /chat|browser|oauth|device|sign[_ -]?in|log[_ -]?in/i.test(
          `${method.methodId} ${method.name} ${method.description}`,
        ),
      ) ?? agentMethods[0]
    return preferred ? { methodId: preferred.methodId, name: preferred.name || preferred.methodId } : undefined
  }

  /**
   * Surfaces one permission request in the chat session. The request is
   * rejected outright when it names another session; otherwise the agent
   * keeps waiting until the user picks an option (or the turn stops or the
   * chat closes, which decline it).
   */
  protected handlePermissionRequest(wireId: string | number, params: unknown): void {
    const request = (params ?? {}) as {
      sessionId?: unknown
      title?: unknown
      description?: unknown
      subject?: Record<string, any> | null
      toolCall?: Record<string, any> | null
      options?: Array<Record<string, any>>
    }
    if (
      this.record.providerSessionId !== undefined &&
      request.sessionId !== this.record.providerSessionId
    ) {
      // A request for another session must never be answered with this
      // session's user choice.
      this.rpc?.respondError(
        wireId,
        -32602,
        `Permission request arrived for a different session (expected ${this.record.providerSessionId}).`,
      )
      return
    }
    const options: NativeAgentPermissionOption[] = []
    for (const option of Array.isArray(request.options) ? request.options : []) {
      if (typeof option?.optionId === 'string' && typeof option?.name === 'string') {
        options.push({
          optionId: option.optionId,
          name: option.name,
          kind: String(option.kind ?? ''),
        })
      }
    }
    if (this.pendingPermission) {
      // One request at a time; a stale or duplicate request is declined so
      // the agent is never left hanging on it.
      this.rpc?.respond(this.pendingPermission.id, { outcome: { outcome: 'cancelled' } })
    }
    // The card is identified by a RocKIT-generated opaque token, never by
    // the wire id: wire ids are connection-local (a fresh connection can
    // reuse them), so answering by wire id would let a stale click answer a
    // newer request that happens to carry the same id. The token is unique
    // per request for the lifetime of the backend.
    const token = id('perm')
    this.pendingPermission = { id: wireId, token, options }
    this.record.session.pendingPermission = {
      requestId: token,
      ...this.permissionRequestContext(request),
      options,
    }
    appendActivity(
      this.record.session,
      'Permission requested',
      'Permission request',
      { requestId: token, options },
    )
    this.publish()
  }

  /**
   * Human-readable context for a permission request, as safe plain text: the
   * standard v2 `title`/`description`/`subject` (tool call or command) or,
   * for v1 peers, the required `toolCall` action. Values are coerced,
   * bounded, and rendered as text by the UI — never as markup.
   */
  protected permissionRequestContext(request: {
    title?: unknown
    description?: unknown
    subject?: Record<string, any> | null
    toolCall?: Record<string, any> | null
  }): { title: string; description?: string } {
    const safe = (value: unknown, maxLength: number): string =>
      typeof value === 'string' ? value.trim().slice(0, maxLength) : ''
    const title = safe(request.title, 400)
    const lines: string[] = []
    const description = safe(request.description, 2000)
    if (description) {
      lines.push(description)
    }
    const subject = request.subject
    if (subject && typeof subject === 'object') {
      if (subject.type === 'command') {
        const command = safe(subject.command, 1000)
        if (command) {
          lines.push(`Command: ${command}`)
        }
        const cwd = safe(subject.cwd, 1000)
        if (cwd) {
          lines.push(`Working directory: ${cwd}`)
        }
      } else if (subject.type === 'tool_call' && subject.toolCall && typeof subject.toolCall === 'object') {
        const toolTitle = safe(subject.toolCall.title, 400)
        if (toolTitle) {
          lines.push(`Tool call: ${toolTitle}`)
        }
      }
    }
    // v1 carries the action in the required `toolCall` parameter.
    const toolCall = request.toolCall
    if (toolCall && typeof toolCall === 'object') {
      const toolTitle = safe(toolCall.title, 400)
      if (toolTitle) {
        lines.push(`Tool call: ${toolTitle}`)
      }
    }
    return {
      title: title || `${this.launchConfig.label} requests permission`,
      description: lines.length ? lines.join('\n') : undefined,
    }
  }

  /**
   * Answers the pending permission request. The token of the card the user
   * clicked must match the pending request's own token: a stale click (an
   * older card still on screen, a card from before a reconnect, or a card
   * of another chat) is ignored instead of consuming the current request,
   * even when the wire ids or option ids happen to match. An omitted
   * option declines it.
   */
  respondToPermission(requestId: string, optionId?: string): void {
    const pending = this.pendingPermission
    if (!pending || pending.token !== requestId) {
      return
    }
    this.pendingPermission = undefined
    this.record.session.pendingPermission = undefined
    if (optionId && pending.options.some((option) => option.optionId === optionId)) {
      this.rpc?.respond(pending.id, { outcome: { outcome: 'selected', optionId } })
    } else {
      this.rpc?.respond(pending.id, { outcome: { outcome: 'cancelled' } })
    }
    this.publish()
  }

  /** Declines a pending permission request without user interaction. */
  protected declinePendingPermission(): void {
    const pending = this.pendingPermission
    this.pendingPermission = undefined
    this.record.session.pendingPermission = undefined
    if (pending) {
      this.rpc?.respond(pending.id, { outcome: { outcome: 'cancelled' } })
    }
  }

  /**
   * Dismisses a permission request the agent cancelled itself
   * (`$/cancel_request`): the card disappears and no answer is sent, because
   * the requester already withdrew the question. The agent names its own
   * wire request id here, so the match is on the wire id — not the UI token.
   */
  protected dismissCancelledPermissionRequest(requestId: unknown): void {
    const pending = this.pendingPermission
    if (!pending || String(requestId) !== String(pending.id)) {
      return
    }
    this.pendingPermission = undefined
    this.record.session.pendingPermission = undefined
    appendActivity(
      this.record.session,
      'The agent withdrew its permission request',
      'Permission request',
      { requestId: String(pending.id) },
    )
    this.publish()
  }

  dispose(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    this.declinePendingPermission()
    this.pendingCancel?.()
    this.pendingCancel = undefined
    this.turnActive = false
    for (const message of this.assistantMessages.values()) {
      message.streaming = false
    }
    this.teardown()
  }

  /**
   * Synchronous shutdown teardown for backend/application exit: skips the
   * protocol close handshake and hard-kills the owned process tree, because
   * shutdown hooks run synchronously and their unref'd cleanup timers cannot
   * keep the event loop alive. The transport's process-exit hook performs the
   * same kill as a final guarantee.
   */
  disposeForShutdown(): void {
    this.closed = true
    this.declinePendingPermission()
    this.pendingCancel?.()
    this.pendingCancel = undefined
    this.turnActive = false
    for (const message of this.assistantMessages.values()) {
      message.streaming = false
    }
    const rpc = this.rpc
    this.rpc = undefined
    rpc?.killTreeSync()
  }

  protected async ensureStarted(): Promise<void> {
    if (this.rpc && this.sessionReady) {
      return
    }
    // Concurrent sends share one startup: a second send awaits the same
    // negotiation and session setup instead of racing a second connection or
    // dispatching on a half-started one. The startup also goes through the
    // shared exclusivity chain, so it can never run in parallel with a
    // pending sign-in.
    if (!this.startingPromise) {
      this.startingPromise = this.runExclusive(() => this.start()).finally(() => {
        this.startingPromise = undefined
      })
    }
    return this.startingPromise
  }

  /**
   * Runs one connection-level operation at a time (see `exclusiveChain`):
   * startup, session setup, and sign-in never overlap on this adapter.
   */
  protected runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.exclusiveChain.then(operation)
    this.exclusiveChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  protected async start(): Promise<void> {
    this.assertOpen()
    this.starting = true
    try {
      await this.ensureNegotiated()
      if (!this.sessionReady) {
        this.assertRequiredSessionMcpSupport()
        await this.setUpSession()
        this.sessionReady = true
      }
    } catch (error) {
      this.releaseConnection()
      throw error
    } finally {
      this.starting = false
    }
  }

  /**
   * Ensures a negotiated connection without setting up a session (the
   * sign-in path: authentication must be possible before any session
   * exists). Concurrent callers share one negotiation.
   */
  protected async ensureNegotiated(): Promise<void> {
    if (this.rpc) {
      return
    }
    if (!this.negotiationPromise) {
      this.negotiationPromise = this.negotiate().finally(() => {
        this.negotiationPromise = undefined
      })
    }
    return this.negotiationPromise
  }

  protected async negotiate(): Promise<void> {
    this.assertOpen()
    let initialized: Record<string, any> | undefined
    let v2Failure: unknown
    try {
      initialized = await this.initializeConnection(ACP_V2_INITIALIZE_PARAMS)
    } catch (error) {
      if (this.runtimeFailure) {
        // The process failed to launch or died before answering. This is a
        // launch failure, not a negotiation result; retrying with v1 would
        // only duplicate the crash, so report it directly.
        throw new Error(
          this.decorateTrustRefusal(
            `The ${this.launchConfig.label} failed to start: ${this.runtimeFailure}`,
          ),
        )
      }
      if (
        !(error instanceof JsonRpcResponseError) ||
        // Only a protocol-version rejection is a negotiation result; any
        // other peer answer (internal error, unknown method) must be
        // reported as-is instead of being retried on a fresh v1 connection.
        !isProtocolVersionRejection(error)
      ) {
        // Timeouts and transport deaths say nothing about the wire
        // version; only a peer that actually answered with a version
        // rejection justifies the v1 retry below.
        if (error instanceof JsonRpcResponseError) {
          // A real peer answer that is not a version rejection (for
          // example an authentication-required initialize error): report
          // it as-is, with the provider's sign-in instructions appended
          // when it is about credentials. It must never be retried over a
          // fresh v1 connection — only the version-rejection check above
          // decides that — so the strict negotiation is not weakened.
          const data = error.data as { errorName?: unknown } | undefined
          throw new Error(
            this.decorateAuthError(
              `The ${this.launchConfig.label} rejected the ACP v2 handshake: ${error.message}`,
              data?.errorName,
            ),
          )
        }
        throw error
      }
      // The v2 rejection is a version negotiation result; retry below with
      // the v1 request shape on a fresh connection.
      v2Failure = error
    }
    if (!initialized || initialized.protocolVersion !== 2) {
      // The peer negotiated down to v1 (or rejected v2). Release this
      // connection and continue on a fresh one so the peer receives the
      // v1 client metadata and capabilities.
      this.assertOpen()
      this.releaseConnection()
      try {
        initialized = await this.initializeConnection(ACP_V1_INITIALIZE_PARAMS)
      } catch (v1Failure) {
        throw this.describeNegotiationFailure(v2Failure, v1Failure)
      }
    }
    const wireVersion: AcpWireVersion = initialized.protocolVersion === 2 ? 2 : 1
    this.wireVersion = wireVersion
    this.initializedResult = initialized
    this.agentCapabilities =
      (wireVersion === 2 ? initialized.capabilities : initialized.agentCapabilities) ?? {}
    this.authMethods = Array.isArray(initialized.authMethods) ? initialized.authMethods : []
  }

  protected assertOpen(): void {
    if (this.closed) {
      throw new Error('The native agent chat session was closed.')
    }
  }

  /**
   * Fails closed for launches that depend on the ACP session `mcpServers`
   * actually reaching the agent (see `requireSessionMcpServers`): a peer
   * that does not advertise MCP server support on the negotiated wire gets
   * no session and no prompt, instead of a chat whose RO-Crate MCP tools
   * silently never arrive.
   *
   * The check is {@link advertisesSessionMcpSupport} — the same shared
   * predicate the launch probe used before the chat existed. On v2 it
   * requires stdio specifically (RocKIT's RO-Crate MCP proxy is a stdio
   * server, so an HTTP-only v2 build cannot receive it); the v1 Pi
   * discriminator stays `mcpCapabilities.http`, pinned to the known
   * MCP-forwarding builds, with the live MCP round trip as the actual
   * acceptance proof.
   */
  protected assertRequiredSessionMcpSupport(): void {
    if (!this.launchConfig.requireSessionMcpServers) {
      return
    }
    if (
      this.initializedResult &&
      this.wireVersion !== undefined &&
      advertisesSessionMcpSupport(this.initializedResult, this.wireVersion)
    ) {
      return
    }
    throw new Error(
      `The ${this.launchConfig.label} does not advertise MCP server support on the negotiated ` +
        'ACP wire, so the RO-Crate MCP servers passed in session setup would never reach the ' +
        'agent. Point the configured entry point at a build that forwards them ' +
        '(for Pi: the pi-acp PR #164 port, an MCP-forwarding adapter build; ' +
        'see docs/acp-provider-probes-27724.md). ' +
        `(Negotiated ACP v${this.wireVersion ?? '?'}; RocKIT passes the RO-Crate proxy as a stdio server.)`,
    )
  }

  /**
   * Launches the agent process, sends one `initialize` request, and returns
   * the negotiated initialization result. The connection is released when
   * the request fails.
   */
  protected async initializeConnection(
    initializeParams: Record<string, unknown>,
  ): Promise<Record<string, any>> {
    const rpc = this.launchRpc()
    try {
      const initialized = (await rpc.request('initialize', initializeParams, {
        // A peer that never answers `initialize` must not hang the chat
        // forever.
        timeoutMs: AcpAgentAdapter.initializeTimeoutMs,
      })) as Record<string, any>
      if (!initialized || typeof initialized.protocolVersion !== 'number') {
        throw new Error('the initialize response carried no protocol version')
      }
      if (initialized.protocolVersion !== 1 && initialized.protocolVersion !== 2) {
        throw new Error(`the agent only supports ACP v${initialized.protocolVersion}`)
      }
      return initialized
    } catch (error) {
      this.releaseConnection()
      throw error
    }
  }

  protected launchRpc(): JsonRpcChildProcess {
    // Defensive: never orphan a live connection when launching a new one.
    if (this.rpc) {
      this.releaseConnection()
    }
    // A fresh connection is a fresh wire-id namespace: message ids and tool
    // call ids the dead connection streamed must never map onto the new
    // connection's rows. Without this reset, a retry after a streamed
    // process exit appends the retried turn's chunks onto the dead turn's
    // partial assistant row (v1 unkeyed chunks and reused v2 message ids
    // resolve to the same map keys) and merges its tool updates into the
    // dead turn's activity entry. The finalized partial rows stay in the
    // transcript as the record of the dead turn.
    this.assistantMessages.clear()
    this.toolMessages.clear()
    this.toolStates.clear()
    // A fresh connection re-arms runtime failure handling so a previous
    // crash cannot shadow errors from the new connection.
    this.runtimeFailure = undefined
    this.trustRefusalReported = false
    this.sessionReady = false
    const env: NodeJS.ProcessEnv = { ...process.env, ...this.launchConfig.env }
    const rpc = new JsonRpcChildProcess(
      this.launchConfig.command,
      [...this.launchConfig.args],
      // The process working directory (for example a harness checkout) is
      // distinct from the crate directory sent in ACP session setup.
      this.launchConfig.processCwd ?? this.record.session.cwd,
      env,
    )
    this.rpc = rpc
    // Events are bound per connection: once a connection is released or
    // replaced, its late events (notably exit after teardown) are ignored.
    rpc.on('message', (message: JsonRpcMessage) => {
      if (this.rpc === rpc && !this.closed) {
        this.handleMessage(message)
      }
    })
    rpc.on('error', (error: Error) => {
      if (this.rpc === rpc && !this.closed) {
        this.handleRuntimeFailure(error.message)
      }
    })
    rpc.on('exit', ({ code, signal }: { code: number | null; signal: string | null }) => {
      if (this.rpc === rpc && !this.closed) {
        this.handleRuntimeFailure(
          `The ${this.launchConfig.label} exited (code=${code ?? 'null'}, signal=${signal ?? 'null'}).`,
        )
      }
    })
    rpc.on('stderr', (line: string) => {
      for (const entry of line.split(/\r?\n/)) {
        const output = entry.trim()
        if (!output || isAcpProtocolFrame(output)) {
          continue
        }
        appendActivity(this.record.session, `${this.launchConfig.label} output`, 'stderr', output)
        this.reportWorkspaceTrustRefusal(output)
        this.publish()
      }
    })
    return rpc
  }

  /**
   * Surfaces the launch's workspace-trust hint when the agent reports the
   * crate folder is not trusted. The raw stderr line already landed as an
   * activity entry; the hint is the actionable part (how to trust the
   * folder through the agent's own mechanism), so it gets its own visible
   * message instead of staying buried in agent output. Reported once per
   * connection; a fresh connection may report it again.
   */
  protected reportWorkspaceTrustRefusal(line: string): void {
    const hint = this.launchConfig.workspaceTrustHint
    if (!hint || this.trustRefusalReported || !WORKSPACE_TRUST_REFUSAL_PATTERN.test(line)) {
      return
    }
    this.trustRefusalReported = true
    appendMessage(
      this.record.session,
      'error',
      `${this.launchConfig.label} reports this workspace is not trusted, so its crate-local settings and the RO-Crate MCP tools stay disabled.\n\n${hint}`,
    )
  }

  /** Session capabilities of the negotiated wire version. */
  protected get sessionCapabilities(): Record<string, any> | undefined {
    if (this.wireVersion === 2) {
      return this.agentCapabilities?.session
    }
    return this.agentCapabilities?.sessionCapabilities
  }

  protected async setUpSession(): Promise<void> {
    const capabilities = this.sessionCapabilities
    if (this.wireVersion === 2 && !capabilities) {
      throw new Error(`The ${this.launchConfig.label} does not support ACP v2 sessions.`)
    }
    const mcpServer = this.record.mcpServer
    if (mcpServer && this.wireVersion === 2 && !capabilities?.mcp?.stdio) {
      throw new Error(`The ${this.launchConfig.label} does not support stdio MCP servers.`)
    }
    // v1 makes stdio the mandatory MCP baseline, so no capability check is needed.
    const setup: Record<string, unknown> = {
      cwd: this.record.session.cwd,
      mcpServers: mcpServer ? [this.mcpServerParams(mcpServer)] : [],
    }
    if (capabilities?.systemPrompt) {
      setup.systemPrompt = {
        mode: 'append',
        content: [{ type: 'text', text: ROCKIT_AGENT_CONTEXT_PROMPT }],
      }
      this.rockitContextPending = false
    }
    const setupTimeout = { timeoutMs: AcpAgentAdapter.sessionSetupTimeoutMs }
    // v2 requires `session/resume`; v1 gates it behind `sessionCapabilities.resume`.
    const resumeSupported = this.wireVersion === 2 || Boolean(capabilities?.resume)
    if (this.record.providerSessionId && resumeSupported) {
      try {
        const resumed = (await this.requestSessionSetup(
          'session/resume',
          {
            ...setup,
            sessionId: this.record.providerSessionId,
          },
          setupTimeout,
        )) as Record<string, any> | undefined
        // A resumed session re-enters the same manual-approval rule as a
        // new one: v2 peers return the session's `configOptions` and v1
        // peers its `modes` in the resume response when they advertise
        // permission-mode state, so the check runs on whatever the peer
        // reports instead of silently trusting the stored session.
        await this.applyManualApprovalMode(resumed ?? {})
        this.updateSessionModel(resumed)
        this.publish()
        return
      } catch (error) {
        const responseCode = (error as { responseCode?: number } | undefined)?.responseCode
        if (responseCode !== -32002) {
          throw error
        }
        this.startTranscriptFallback()
      }
    } else if (this.record.providerSessionId && !resumeSupported) {
      // The agent cannot resume; restore the stored transcript with the next prompt.
      this.startTranscriptFallback()
    }
    if (!capabilities?.systemPrompt) {
      // A brand-new session is about to be created on a peer that only
      // receives the RocKIT workspace context through the first prompt:
      // that prompt belongs to THIS session, so the flag consumed by an
      // earlier session's first prompt (typically on a dead connection the
      // peer exited) is re-armed — the new session must receive the
      // context again. A resumed session keeps its own history, context
      // included, and is never re-armed.
      this.rockitContextPending = true
    }
    const started = (await this.requestSessionSetup('session/new', setup, setupTimeout)) as
      | { sessionId?: string }
      | undefined
    if (typeof started?.sessionId !== 'string') {
      throw new Error(`The ${this.launchConfig.label} did not return a session ID.`)
    }
    this.record.providerSessionId = started.sessionId
    await this.applyManualApprovalMode(started)
    this.updateSessionModel(started as Record<string, any>)
    this.publish()
  }

  /**
   * One session-setup request whose peer errors keep their authentication
   * signal: `session/new` and `session/resume` can fail because the stored
   * login is missing or expired, and those failures must carry the
   * provider's sign-in instructions like prompt errors do.
   */
  protected async requestSessionSetup(
    method: string,
    params: Record<string, unknown>,
    options: { timeoutMs: number },
  ): Promise<unknown> {
    try {
      return await this.rpc!.request(method, params, options)
    } catch (error) {
      if (error instanceof JsonRpcResponseError) {
        const data = error.data as { errorName?: unknown } | undefined
        const wrapped = new Error(this.decorateAuthError(error.message, data?.errorName))
        // Keep the negotiated error code (the resume fallback matches
        // -32002 "session not found" on it).
        ;(wrapped as Error & { responseCode?: number }).responseCode = error.code
        throw wrapped
      }
      throw error
    }
  }

  /**
   * Arms the transcript fallback: the next prompt starts a new provider
   * session and carries the earlier transcript along as context. The
   * visible announcement happens where the fallback is actually consumed
   * (see {@link announceTranscriptFallback}), so it appears exactly when
   * a new agent session takes over — never for a fallback a stop or a
   * failed setup prevented from being used.
   */
  protected startTranscriptFallback(): void {
    this.restoredContextPending = hasRestorableConversation(this.record.session.messages)
    this.restoredContextMessages = this.restoredContextPending
      ? [...this.record.session.messages]
      : []
  }

  /**
   * Tells the user, visibly, that the prompt continues in a new provider
   * session with the earlier transcript passed along as context — for a
   * stale stored provider session, a peer without resume support, and an
   * SDK-era saved chat that never carried a provider session id alike.
   * Marked as a `new-provider-session` notice so the chat timeline shows
   * it instead of dropping it with the hidden system chatter.
   */
  protected announceTranscriptFallback(): void {
    appendNoticeMessage(
      this.record.session,
      'new-provider-session',
      `This chat could not be resumed in the ${this.launchConfig.label}; a new agent session will be started and the earlier transcript passed along as context.`,
    )
  }

  /**
   * Agents whose default permission mode approves work on their own (Auto,
   * Bypass, YOLO, and the launch-verified additions of
   * {@link AcpAgentLaunchConfig.autoApprovingModeValues} — ZCode's
   * guarded/edit) contradict RocKIT's approval policy: permission requests
   * must surface in the chat, never be answered silently. When the session
   * advertises a permission-mode option that is currently auto-approving
   * and offers a manual choice — from {@link AcpAgentLaunchConfig.manualModeValues}
   * when the launch verified a vocabulary, else the generic `default` /
   * Manual / Ask heuristics — the client switches to it right after setup:
   * the same choice a user makes in the agent's own mode picker. For a
   * verified vocabulary the same switch-or-refuse rule covers a mode
   * option whose current value is merely unconfirmed — blank, missing, or
   * outside everything the launch verified (a custom ZCODE_ACP_MODE) —
   * while a confirmed-safe current value (a verified manual mode, or a
   * {@link AcpAgentLaunchConfig.safeModeValues} passive value like ZCode's
   * read-only plan) is preserved untouched.
   *
   * Fail-closed by default (`require-manual`): when the transition cannot
   * happen — no manual choice offered, the switch rejected, or the peer
   * still reporting an auto-approving or unconfirmed mode afterwards —
   * session setup fails with an actionable error and no prompt is ever
   * sent. Launches whose permission mode RocKIT itself picked (the bundled
   * Codex adapter) opt into `best-effort`, which keeps the historical
   * behavior of running on with the prompts still surfacing. Agents that
   * advertise no mode state are left on their ordinary defaults under both
   * policies. The switch itself is always session-scoped (a
   * `session/set_config_option` / `session/set_mode` request); the agent's
   * stored settings are never rewritten.
   */
  protected async applyManualApprovalMode(started: Record<string, any>): Promise<void> {
    const mode = this.permissionModeOption(started)
    if (!mode || !mode.autoApproving) {
      if (
        !mode &&
        this.wireVersion === 2 &&
        (this.launchConfig.manualModeValues?.length ||
          this.launchConfig.autoApprovingModeValues?.length)
      ) {
        // A v2 session answer without a v2 permission-mode config option —
        // an empty configOptions array, an option list without a mode
        // entry, or no mode state at all — never confirms the permission
        // mode for a launch that verified one. The v1 `modes` wire shape
        // is not part of negotiated v2, so whatever it reports beside the
        // empty option list cannot be trusted as the session's mode (a
        // v2 peer reporting "build" only through modes stays unconfirmed).
        // Fail closed before any prompt.
        this.handleUnmanualApprovalMode(
          'its ACP v2 session answer carried no permission-mode config option, so its ' +
            'permission mode stays unconfirmed' +
            (this.launchConfig.manualModeValues?.length
              ? ` (verified manual modes: ${this.launchConfig.manualModeValues.join(', ')})`
              : ''),
        )
      }
      if (!mode || !this.isUnconfirmedModeValue(mode.currentValue)) {
        // No mode state at all on a non-verified launch, or a confirmed
        // current value (verified manual, or a verified safe passive value
        // like ZCode's read-only plan): nothing to switch.
        return
      }
      // A present mode option whose current value is unconfirmed for a
      // verified vocabulary — blank, missing, or outside everything the
      // launch verified — falls through to the same switch-or-refuse rule
      // as an auto-approving mode: it is switched to the verified manual
      // choice or the session fails closed, never run unconfirmed.
    }
    const sessionId = this.record.providerSessionId!
    const manualValue = mode.manualValue
    if (!manualValue) {
      const verified = this.launchConfig.manualModeValues
      this.handleUnmanualApprovalMode(
        (mode.autoApproving
          ? `it started in the auto-approving permission mode "${mode.currentValue}" and offers no manual permission choice`
          : mode.currentValue
            ? `it reported the unverified permission mode "${mode.currentValue}" and offers no manual permission choice`
            : 'it reported no current permission mode and offers no manual permission choice') +
          (verified?.length ? ` (verified manual modes: ${verified.join(', ')})` : ''),
      )
      return
    }
    try {
      let switched: Record<string, any> | undefined
      if (this.wireVersion === 2) {
        switched = (await this.rpc!.request(
          'session/set_config_option',
          // v2 select values carry the `id` type discriminator.
          { sessionId, configId: mode.configId, value: manualValue, type: 'id' },
          { timeoutMs: AcpAgentAdapter.sessionSetupTimeoutMs },
        )) as Record<string, any> | undefined
      } else {
        switched = (await this.rpc!.request(
          'session/set_mode',
          { sessionId, modeId: manualValue },
          { timeoutMs: AcpAgentAdapter.sessionSetupTimeoutMs },
        )) as Record<string, unknown> | undefined
      }
      // The switch answer's own mode state decides: a peer that still reports
      // an auto-approving current mode has not actually transitioned.
      const after = switched ? this.permissionModeOption(switched) : undefined
      if (after?.autoApproving) {
        this.handleUnmanualApprovalMode(
          `the switch to "${manualValue}" was answered with the auto-approving permission mode "${after.currentValue}" still active`,
        )
        return
      }
      if (this.launchConfig.manualModeValues?.length) {
        // A verified manual vocabulary accepts only the requested value. On
        // v2 the answer reports the complete option list, so anything other
        // than the requested mode — a different, unverified value or no
        // mode state at all — never confirms the verified manual mode, and
        // no prompt leaves before that confirmation. On v1 the set_mode
        // answer is unspecified and may carry no state (the request-level
        // acknowledgement is the v1 confirmation), but whatever mode state
        // it does report must be the requested value.
        if (this.wireVersion === 2 && after?.currentValue !== manualValue) {
          this.handleUnmanualApprovalMode(
            after
              ? `the switch to "${manualValue}" was answered with the unverified permission mode "${after.currentValue}"`
              : `the switch to "${manualValue}" was not confirmed: the answer carried no permission-mode state`,
          )
          return
        }
        if (this.wireVersion === 1 && after && after.currentValue !== manualValue) {
          this.handleUnmanualApprovalMode(
            `the switch to "${manualValue}" was answered with the unverified permission mode "${after.currentValue}"`,
          )
          return
        }
      }
      appendActivity(
        this.record.session,
        `${this.launchConfig.label} approval mode set to ${manualValue}`,
        'Approval mode',
        { configId: mode.configId, value: manualValue },
      )
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      this.handleUnmanualApprovalMode(
        `switching its ${mode.autoApproving ? 'auto-approving' : 'unverified'} permission mode ` +
          `"${mode.currentValue || '(none)'}" to the manual permission choice "${manualValue}" failed: ${reason}`,
      )
    }
  }

  /**
   * Reacts to a session that stays in an auto-approving permission mode:
   * `best-effort` launches keep running (the mode choice is RocKIT's own),
   * every other launch fails with an actionable setup error so no prompt is
   * sent to an agent that approves work on its own.
   */
  protected handleUnmanualApprovalMode(reason: string): void {
    if (this.launchConfig.manualApprovalPolicy === 'best-effort') {
      appendActivity(
        this.record.session,
        `${this.launchConfig.label} kept an auto-approving permission mode`,
        'Approval mode',
        { reason },
      )
      return
    }
    throw new Error(
      `The ${this.launchConfig.label} session cannot run with manual approvals: ${reason}. ` +
        'RocKIT only sends prompts to agents that ask before acting; ' +
        'switch the agent\u2019s default permission mode to manual in its own settings and start a new chat.',
    )
  }

  /**
   * Reads the session's permission-mode state: v2 carries `configOptions`
   * whose standardized `category: 'mode'` entry may use any `configId` and
   * may group its values; v1 carries a `modes` object (`currentModeId` per
   * the spec, `currentMode` accepted for older peers). The v1 `modes`
   * shape is read on a negotiated v1 wire only — on v2 the mode state must
   * come from the configOptions entry, and an answer without one reports
   * no mode at all (verified-vocabulary launches fail closed on that in
   * {@link applyManualApprovalMode}). Returns the option's config id, its
   * current value, whether that value auto-approves, and the manual value
   * it offers (groups included). For a launch with a verified mode
   * vocabulary, a current value that is neither auto-approving nor
   * confirmed safe (verified manual, or a verified safe passive value like
   * ZCode's read-only plan) also reports the manual choice: the session
   * must be switched to it or refused, never run unconfirmed.
   */
  protected permissionModeOption(
    started: Record<string, any>,
  ): { configId: string; currentValue: string; autoApproving: boolean; manualValue?: string } | undefined {
    const autoApprovingValue = (value: unknown): boolean => {
      if (typeof value !== 'string') {
        return false
      }
      const trimmed = value.trim()
      return (
        /bypass|yolo|^auto$/i.test(trimmed) ||
        // Launch-verified vocabulary wins for providers whose auto-approving
        // mode names the shared patterns do not match (ZCode's guarded/edit).
        Boolean(this.launchConfig.autoApprovingModeValues?.includes(trimmed))
      )
    }
    /** True when the current value must be switched away from (or refused). */
    const needsManualSwitch = (value: string): boolean =>
      autoApprovingValue(value) || this.isUnconfirmedModeValue(value)
    const choiceId = (choice: Record<string, any>): string => String(choice.value ?? choice.id ?? '')
    /** Flattens v2 select values, which may be grouped under headers. */
    const flatChoices = (options: unknown): Array<Record<string, any>> => {
      if (!Array.isArray(options)) {
        return []
      }
      const flat: Array<Record<string, any>> = []
      for (const entry of options) {
        if (!entry || typeof entry !== 'object') {
          continue
        }
        if (Array.isArray((entry as Record<string, any>).options)) {
          // A group: { groupId, name, options: [...] }
          flat.push(...flatChoices((entry as Record<string, any>).options))
        } else {
          flat.push(entry as Record<string, any>)
        }
      }
      return flat
    }
    const manualChoice = (choices: Array<Record<string, any>>): string | undefined => {
      const verified = this.launchConfig.manualModeValues
      if (verified?.length) {
        // The launch's verified manual vocabulary decides: only a value
        // from that list counts, and no heuristic fallback guesses a
        // "manual" mode the launch has not verified for this provider —
        // an offer that matches none of them fails closed.
        const offered = new Set(choices.map((choice) => choiceId(choice)))
        return verified.find((value) => offered.has(value))
      }
      const preferred =
        choices.find((choice) => choiceId(choice) === 'default') ??
        choices.find((choice) => /manual|ask/i.test(String(choice.name ?? '')))
      return preferred ? choiceId(preferred) : undefined
    }
    if (Array.isArray(started.configOptions)) {
      // The standardized discriminator is `category === 'mode'` with an
      // arbitrary `configId`; the `configId === 'mode'` match stays as a
      // fallback for v2-preview peers that predate the category field.
      // Unmatched structures stay unmatched — the manual-approval rule
      // never fails open by guessing an option into a mode.
      const option = started.configOptions.find(
        (entry: Record<string, any>) =>
          entry?.category === 'mode' || entry?.configId === 'mode' || entry?.id === 'mode',
      )
      if (option) {
        const current = String(option.currentValue ?? option.current ?? '')
        return {
          configId: String(option.configId ?? option.id ?? 'mode'),
          currentValue: current,
          autoApproving: autoApprovingValue(current),
          manualValue: needsManualSwitch(current)
            ? manualChoice(flatChoices(option.options))
            : undefined,
        }
      }
      // An option list without a mode entry is not itself mode state. The
      // v1 `modes` object below is the fallback for a negotiated v1 wire
      // only — a v1 bridge that sends an empty configOptions array
      // alongside its modes state is still classified from the modes it
      // reports. On v2 the mode state must come from the configOptions
      // entry: an answer without one leaves the mode unconfirmed, and a
      // launch with a verified mode vocabulary fails closed on it (see
      // applyManualApprovalMode) instead of trusting a v1 wire shape the
      // negotiated protocol does not define.
    }
    if (this.wireVersion !== 1) {
      return undefined
    }
    const modes = started.modes
    if (modes && typeof modes === 'object') {
      const current = String(modes.currentModeId ?? modes.currentMode ?? '')
      return {
        configId: 'mode',
        currentValue: current,
        autoApproving: autoApprovingValue(current),
        manualValue: needsManualSwitch(current)
          ? manualChoice(Array.isArray(modes.availableModes) ? modes.availableModes : [])
          : undefined,
      }
    }
    return undefined
  }

  /**
   * True when a reported permission-mode value is unconfirmed for a launch
   * with a verified mode vocabulary: not auto-approving (that path always
   * switches), not one of the verified manual switch targets, and not one
   * of the verified safe passive values (ZCode's read-only `plan`, more
   * restrictive than its verified manual `build`, is preserved instead of
   * switched). Blank and missing values are unconfirmed too — a session
   * whose mode the peer never stated is never run on guesses. Launches
   * without a verified vocabulary keep their generic heuristics: only the
   * shared auto-approving patterns switch.
   */
  protected isUnconfirmedModeValue(value: string): boolean {
    if (!this.launchConfig.manualModeValues?.length) {
      return false
    }
    if (this.launchConfig.manualModeValues.includes(value)) {
      return false
    }
    return !(this.launchConfig.safeModeValues?.includes(value) ?? false)
  }

  protected mcpServerParams(mcpServer: NativeAgentMcpServer): Record<string, unknown> {
    const params: Record<string, unknown> = {
      name: mcpServer.name,
      command: mcpServer.command,
      args: mcpServer.args,
      env: Object.entries(mcpServer.env).map(([name, value]) => ({ name, value })),
    }
    if (this.wireVersion === 2) {
      // v2 requires the transport discriminator; v1 stdio servers have none.
      params.type = 'stdio'
    }
    return params
  }

  protected handleMessage(message: JsonRpcMessage): void {
    if (message.id !== undefined && message.id !== null && message.method) {
      if (message.method === 'session/request_permission') {
        // RocKIT never silently approves agent permission requests; they
        // are surfaced in the chat until the user answers.
        this.handlePermissionRequest(message.id, message.params)
        return
      }
      this.rpc?.respondError(message.id, -32601, `Unsupported client method: ${message.method}`)
      return
    }
    if (message.method === '$/cancel_request') {
      // The agent withdrew a request it issued (per the negotiated spec the
      // id only ever matches a request from that sender): dismiss the card
      // without answering it.
      const params = (message.params ?? {}) as { requestId?: unknown }
      this.dismissCancelledPermissionRequest(params.requestId)
      return
    }
    if (message.method !== 'session/update') {
      return
    }
    const params = (message.params ?? {}) as { sessionId?: string; update?: Record<string, any> }
    if (params.sessionId !== this.record.providerSessionId) {
      return
    }
    const update = params.update ?? {}
    const kind = update.sessionUpdate
    if (kind === 'config_option_update') {
      this.updateModelOptions(update.configOptions)
      return
    }
    if (kind === 'current_model_update' && typeof update.modelId === 'string') {
      const model = this.record.session.model
      if (model?.setModelMethod === 'session/set_model') {
        this.record.session.model = { ...model, currentValue: update.modelId }
        this.publish()
      }
      return
    }
    if (kind === 'agent_message_chunk' || kind === 'agent_message') {
      const messageId = this.messageKey(update)
      if (!messageId) return
      let assistant = this.assistantMessages.get(messageId)
      if (!assistant) {
        for (const previous of this.assistantMessages.values()) {
          previous.streaming = false
        }
        assistant = appendMessage(this.record.session, 'assistant', '', true)
        this.assistantMessages.set(messageId, assistant)
      }
      if (kind === 'agent_message_chunk') {
        assistant.text += this.contentText(update.content)
      } else if (update.content !== undefined) {
        // Whole-message upsert: a concrete array replaces streamed content.
        assistant.text = this.contentText(update.content)
      }
      this.publish()
      return
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const toolCallId = String(update.toolCallId ?? '')
      if (!toolCallId) return
      const state = { ...(this.toolStates.get(toolCallId) ?? {}) }
      for (const [key, value] of Object.entries(update)) {
        if (value === null) {
          delete state[key]
        } else {
          state[key] = value
        }
      }
      this.toolStates.set(toolCallId, state)
      const details = { ...state, toolUseId: toolCallId, toolName: state.name }
      const title = String(state.title ?? state.name ?? 'tool')
      let activity = this.toolMessages.get(toolCallId)
      if (!activity) {
        for (const assistant of this.assistantMessages.values()) {
          assistant.streaming = false
        }
        activity = appendActivity(this.record.session, `Tool: ${title}`, 'Tool call', details)
        this.toolMessages.set(toolCallId, activity)
      } else {
        activity.text = `Tool: ${title}`
        activity.details = [{ title: 'Tool call', text: prettyJson(details), language: 'json' }]
      }
      this.publish()
      return
    }
    if (kind === 'state_update' && update.state === 'idle' && this.turnActive) {
      // v2 reports turn completion through foreground state updates.
      const error = update.error as { message?: string; name?: string; data?: { errorName?: unknown } } | undefined
      this.completeTurn(
        update.stopReason,
        update.stopReason === 'error'
          ? this.decorateAuthError(
              String(error?.message ?? `The ${this.launchConfig.label} turn failed.`),
              error?.data?.errorName ?? error?.name,
            )
          : undefined,
      )
      return
    }
    if (kind === 'notice' && update.severity === 'error') {
      appendMessage(
        this.record.session,
        'error',
        this.decorateAuthError(
          String(update.description ?? update.title ?? `${this.launchConfig.label} error`),
        ),
      )
      this.publish()
    }
  }

  /** v2 requires `messageId` on chunks; v1 leaves it optional. */
  protected messageKey(update: Record<string, any>): string | undefined {
    if (update.messageId === undefined || update.messageId === null) {
      return this.wireVersion === 1 ? UNKEYED_MESSAGE_KEY : undefined
    }
    const key = String(update.messageId)
    return key || undefined
  }

  protected contentText(content: unknown): string {
    if (Array.isArray(content)) {
      return content.map((block) => this.contentText(block)).join('')
    }
    if (content && typeof content === 'object' && (content as { type?: string }).type === 'text') {
      return String((content as { text?: string }).text ?? '')
    }
    return ''
  }

  /**
   * Finalizes the streamed rows of a failed dispatched turn on a live
   * connection: every streaming assistant row stops streaming (the partial
   * text stays visible as the failed turn's record), and the
   * per-connection stream maps are reset so the retry's chunks, message
   * ids, and tool-call updates resolve to fresh rows — the same reset a
   * fresh connection performs in {@link launchRpc}, applied without
   * releasing the connection the peer is still serving.
   */
  protected finalizeFailedTurnRows(): void {
    for (const assistant of this.assistantMessages.values()) {
      assistant.streaming = false
    }
    this.assistantMessages.clear()
    this.toolMessages.clear()
    this.toolStates.clear()
  }

  /**
   * Normalized turn completion for both wire versions: finalize streaming
   * messages, apply the stop reason, decline any permission request still
   * pending (it cannot outlive its turn), and release a waiting
   * cancellation.
   */
  protected completeTurn(stopReason: string | undefined, errorMessage?: string): void {
    if (!this.turnActive) {
      return
    }
    this.turnActive = false
    this.declinePendingPermission()
    for (const assistant of this.assistantMessages.values()) {
      assistant.streaming = false
    }
    this.assistantMessages.clear()
    if (errorMessage !== undefined) {
      this.record.session.lastError = errorMessage
      appendMessage(this.record.session, 'error', errorMessage)
      this.record.session.status = 'error'
    } else {
      if (stopReason === 'refusal' || stopReason === 'max_tokens' || stopReason === 'max_turn_requests') {
        appendMessage(this.record.session, 'error', `The agent stopped early (${stopReason}).`)
      }
      this.record.session.status = 'ready'
    }
    this.pendingCancel?.()
    this.pendingCancel = undefined
    this.publish()
  }

  protected handleRuntimeFailure(message: string): void {
    this.runtimeFailure = message
    this.declinePendingPermission()
    this.turnActive = false
    this.pendingCancel?.()
    this.pendingCancel = undefined
    for (const assistant of this.assistantMessages.values()) {
      assistant.streaming = false
    }
    this.releaseConnection()
    if (this.starting) {
      // Startup failures are reported once through the negotiation error.
      return
    }
    this.record.session.status = 'error'
    this.record.session.lastError = message
    appendMessage(this.record.session, 'error', message)
    this.publish()
  }

  protected describeRuntimeFailure(): string {
    const base = this.runtimeFailure ?? `The ${this.launchConfig.label} failed.`
    return this.decorateTrustRefusal(base)
  }

  /**
   * Appends the launch's workspace-trust hint to a failure whose agent
   * output reported an untrusted workspace (for example a Gemini CLI that
   * exits with FatalUntrustedWorkspaceError before answering), so the
   * startup error stays actionable.
   */
  protected decorateTrustRefusal(message: string): string {
    const hint = this.launchConfig.workspaceTrustHint
    if (hint && this.trustRefusalReported) {
      return `${message}\n\n${hint}`
    }
    return message
  }

  /**
   * Appends the provider's sign-in instructions to authentication failures
   * so the error stays actionable (for example OpenCode's `auth_required`
   * prompt errors).
   */
  protected decorateAuthError(message: string, errorName?: unknown): string {
    if (this.launchConfig.loginInstructions && looksLikeAuthFailure(message, errorName)) {
      return `${message}\n\n${this.launchConfig.loginInstructions}`
    }
    return message
  }

  /** True when the negotiated version supports the protocol close operation. */
  protected get closeSupported(): boolean {
    if (this.wireVersion === 2) {
      // `session/close` is part of the v2 session baseline.
      return Boolean(this.agentCapabilities?.session)
    }
    return Boolean(this.agentCapabilities?.sessionCapabilities?.close)
  }

  /**
   * Explicit teardown: ask the agent to close the session where the
   * negotiated version supports it, then bound the process cleanup so a
   * hung agent still exits. Chat close and backend shutdown share this path.
   */
  protected teardown(): void {
    const rpc = this.rpc
    this.rpc = undefined
    if (!rpc) {
      return
    }
    const sessionId = this.record.providerSessionId
    if (!this.closeSupported || !sessionId) {
      rpc.dispose()
      return
    }
    // Capture the owned descendants before the protocol close: a provider
    // that exits on `session/close` takes its /proc parentage with it, so
    // the capture must happen while the root is still alive and walkable.
    // dispose (and the synchronous shutdown kill) then reaches a
    // daemonized helper safely by the captured identity even though the
    // root is already gone by then — a later tree walk could not find it.
    rpc.captureOwnedDescendants()
    const cleanupTimer = setTimeout(() => rpc.dispose(), ACP_CLOSE_TIMEOUT_MS)
    if (typeof cleanupTimer.unref === 'function') {
      cleanupTimer.unref()
    }
    rpc.request('session/close', { sessionId })
      .catch(() => undefined)
      .then(() => {
        clearTimeout(cleanupTimer)
        rpc.dispose()
      })
  }

  protected releaseConnection(): void {
    // A pending permission belongs to the connection being released: its
    // wire id can never be answered on a fresh connection, so the card is
    // dismissed and its token invalidated here (best effort — the peer may
    // already be gone).
    this.declinePendingPermission()
    const rpc = this.rpc
    this.rpc = undefined
    this.sessionReady = false
    this.record.session.model = undefined
    this.record.session.effort = undefined
    this.publish()
    rpc?.dispose()
  }

  protected describeNegotiationFailure(v2Failure: unknown, v1Failure: unknown): Error {
    if (this.runtimeFailure) {
      return new Error(
        this.decorateTrustRefusal(
          `The ${this.launchConfig.label} failed to start: ${this.runtimeFailure}`,
        ),
      )
    }
    const describe = (error: unknown): string =>
      error instanceof Error ? error.message : String(error)
    // The structured error identity of each leg (`data.errorName` per the
    // ACP error shape) is inspected before wrapping, not only the combined
    // message text: a v1 initialize leg that answers an auth-required
    // errorName with a message that does not textually look like one still
    // gets the provider's actionable sign-in instructions.
    const errorNameOf = (error: unknown): unknown =>
      error instanceof JsonRpcResponseError
        ? (error.data as { errorName?: unknown } | undefined)?.errorName
        : undefined
    const parts: string[] = []
    if (v2Failure) {
      parts.push(`v2 attempt: ${describe(v2Failure)}`)
    }
    parts.push(`v1 attempt: ${describe(v1Failure)}`)
    const errorName = errorNameOf(v1Failure) ?? errorNameOf(v2Failure)
    // An initialize failure about credentials (the v1 leg of a genuine
    // version down-negotiation can require sign-in) keeps the provider's
    // sign-in instructions, so the combined error stays actionable.
    return new Error(
      this.decorateAuthError(
        `The ${this.launchConfig.label} could not negotiate ACP v1 or v2 (${parts.join('; ')}).`,
        errorName,
      ),
    )
  }
}
