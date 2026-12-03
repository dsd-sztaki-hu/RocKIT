// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import * as React from 'react'
import * as ReactDOM from '@theia/core/shared/react-dom'
import MarkdownIt = require('markdown-it')
import { ApplicationShell, OpenerService, Widget, WidgetManager, open } from '@theia/core/lib/browser'
import { ConfirmDialog } from '@theia/core/lib/browser/dialogs'
import { WebSocketConnectionSource } from '@theia/core/lib/browser/messaging/ws-connection-source'
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget'
import { ClipboardService } from '@theia/core/lib/browser/clipboard-service'
import { QuickInputButton, QuickInputService, QuickPickItem } from '@theia/core/lib/browser/quick-input'
import { FileUri } from '@theia/core/lib/common/file-uri'
import { MessageService } from '@theia/core/lib/common/message-service'
import { nls } from '@theia/core/lib/common/nls'
import URI from '@theia/core/lib/common/uri'
import { FileService } from '@theia/filesystem/lib/browser/file-service'
import { WorkspaceService } from '@theia/workspace/lib/browser'
import { writeUtf8TextFile } from 'rockit-common/lib/browser'
import { inject, injectable, optional } from '@theia/core/shared/inversify'
import { AppStateService } from 'app-state/lib/browser/state/app-state-service'
import { RoCrateEditorWidget } from 'ro-crate-editor/lib/browser/ro-crate-editor-widget'
import {
  NATIVE_AGENT_PROVIDER_LABELS,
  isAcpProtocolFrame,
  looksLikeNativeAuthFailure,
  NativeAgentProvider,
  NativeChatSessionIndex,
  NativeAgentMessage,
  NativeAgentMessageDetail,
  NativeAgentMcpServer,
  NativeAgentService,
  NativeAgentSession,
} from '../common/native-agent-protocol'
import {
  activeStreamingAssistantId,
  buildNativeAgentTimeline,
  dataverseReplacementMayApply,
  NativeAgentTimelineItem,
  nativeAgentWorkingState,
  NativeAgentWorkingState,
  OptimisticUserMessage,
  unmatchedOptimisticUserMessages,
  visibleNativeAgentMessages,
  widgetAcceptsSessionCompletion,
} from './native-chat-view-model'
import './native-agent-chat.css'

export interface NativeAgentChatWidgetOptions {
  instanceId?: string
  provider: NativeAgentProvider
  cwd: string
  mcpServer?: NativeAgentMcpServer
  /** Show the tab while the launcher prepares provider detection and MCP. */
  deferSession?: boolean
  /**
   * Stored chat to reopen instead of starting a new one — how the launcher
   * reaches a disappeared provider's saved history (read-only).
   */
  resumeSessionId?: string
}

type NativeAgentActivityStatus = 'running' | 'done' | 'fail'

type NativeAgentActivityDisplay = {
  message: NativeAgentMessage
  label: string
  status?: NativeAgentActivityStatus
  rawToolName?: string
}

type DataverseUploadReplacementCandidate = {
  key: string
  pendingId: string
  tempPath: string
  cratePath?: string
  pid?: string
  dataverseUrl?: string
}

type NativeAgentChatViewProps = {
  provider: NativeAgentProvider
  cwd: string
  session: NativeAgentSession | undefined
  startupMessage?: string
  startupError?: boolean
  optimisticMessages: OptimisticUserMessage[]
  entityIds: string[]
  activityExpanded: boolean
  onActivityExpandedChange: (expanded: boolean) => void
  onSelectEntity: (entityId: string) => void
  onOpenLink: (href: string) => void
  onCopyChat: () => void
  onShowHistory: () => void
  onSearchPromptHistory: () => Promise<string | undefined>
  onCancel: () => void
  onRespondToPermission: (sessionId: string, requestId: string, optionId?: string) => void
  onSignIn: (sessionId: string) => Promise<void>
  onSetModel: (sessionId: string, modelId: string) => Promise<void>
  onSetEffort: (sessionId: string, effortId: string) => Promise<void>
  modelOptionsLoading: boolean
  onSend: (text: string) => Promise<void>
  onError: (error: unknown) => void
  promptHistory: string[]
}

type NativeAgentChatViewState = {
  draft: string
  sending: boolean
  signingIn: boolean
  changingModel: boolean
  changingEffort: boolean
}

type AgentModelSettingsPickerProps = {
  model: NativeAgentSession['model']
  effort: NativeAgentSession['effort']
  loading: boolean
  disabled: boolean
  changingModel: boolean
  changingEffort: boolean
  onModelChange: (value: string) => void
  onEffortChange: (value: string) => void
}

class AgentModelSettingsPicker extends React.Component<AgentModelSettingsPickerProps, { open: boolean; expanded: boolean; query: string }> {
  override state = { open: false, expanded: false, query: '' }
  protected root: HTMLDivElement | null = null
  protected menu: HTMLDivElement | null = null
  protected trigger: HTMLButtonElement | null = null
  protected searchInput: HTMLInputElement | null = null

  override componentDidMount(): void {
    document.addEventListener('pointerdown', this.handleOutsidePointer)
    window.addEventListener('resize', this.handleViewportChange)
    window.addEventListener('scroll', this.handleViewportChange, true)
  }

  override componentWillUnmount(): void {
    document.removeEventListener('pointerdown', this.handleOutsidePointer)
    window.removeEventListener('resize', this.handleViewportChange)
    window.removeEventListener('scroll', this.handleViewportChange, true)
  }

  protected readonly handleOutsidePointer = (event: PointerEvent): void => {
    if (this.state.open && !this.root?.contains(event.target as Node) && !this.menu?.contains(event.target as Node)) {
      this.setState({ open: false, expanded: false, query: '' })
    }
  }

  protected readonly handleViewportChange = (event: Event): void => {
    if (this.state.open && (!(event.target instanceof Node) ||
        (!this.root?.contains(event.target) && !this.menu?.contains(event.target)))) {
      this.forceUpdate()
    }
  }

  protected readonly openMenu = (): void => {
    this.setState({ open: true, expanded: false, query: '' }, () => this.searchInput?.focus())
  }

  protected readonly closeMenu = (focusTrigger = false): void => {
    this.setState({ open: false, expanded: false, query: '' }, () => {
      if (focusTrigger) this.trigger?.focus()
    })
  }

  override componentDidUpdate(): void {
    if (this.props.disabled && this.state.open) this.setState({ open: false, expanded: false, query: '' })
  }

  protected readonly handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape' && this.state.open) {
      event.preventDefault()
      this.closeMenu(true)
    } else if (event.key === 'ArrowDown' && !this.state.open && !this.props.disabled) {
      event.preventDefault()
      this.openMenu()
    }
  }

  override render(): React.ReactNode {
    const { model, effort, loading, disabled, changingModel, changingEffort, onModelChange, onEffortChange } = this.props
    const query = this.state.query.trim().toLocaleLowerCase()
    const visibleModels = model?.options.filter((entry) =>
      entry.name.toLocaleLowerCase().includes(query) || entry.value.toLocaleLowerCase().includes(query))
    const menuWidth = Math.min(this.state.expanded ? 640 : 340, window.innerWidth - 32)
    const triggerBounds = this.root?.getBoundingClientRect()
    const menuLeft = Math.max(16, Math.min(triggerBounds?.left ?? 16, window.innerWidth - menuWidth - 16))
    const preferredHeight = this.state.expanded ? 520 : 360
    const spaceAbove = (triggerBounds?.top ?? window.innerHeight) - 22
    const spaceBelow = window.innerHeight - (triggerBounds?.bottom ?? window.innerHeight) - 22
    const openAbove = spaceAbove >= preferredHeight || spaceAbove >= spaceBelow
    const menuHeight = Math.min(preferredHeight, Math.max(80, openAbove ? spaceAbove : spaceBelow))
    const menuStyle: React.CSSProperties = {
      width: menuWidth,
      left: menuLeft,
      height: menuHeight,
      ...(openAbove
        ? { bottom: window.innerHeight - (triggerBounds?.top ?? window.innerHeight) + 6 }
        : { top: (triggerBounds?.bottom ?? 0) + 6 }),
    }
    const modelName = model?.options.find((entry) => entry.value === model.currentValue)?.name ?? model?.currentValue
    const effortName = effort?.options.find((entry) => entry.value === effort.currentValue)?.name ?? effort?.currentValue
    const label = [modelName, effortName].filter(Boolean).join(' · ') ||
      (loading ? nls.localize('rockit/agentChat/loadingModels', 'Loading models…') : '')
    return (
      <div
        ref={(element) => { this.root = element }}
        className={`native-agent-settings-picker${this.state.expanded ? ' expanded' : ''}`}
        onKeyDown={this.handleKeyDown}
        onBlur={(event) => {
          const next = event.relatedTarget as Node | null
          if (!event.currentTarget.contains(next) && !this.menu?.contains(next)) {
            this.setState({ open: false, expanded: false, query: '' })
          }
        }}
      >
        <button
          ref={(element) => { this.trigger = element }}
          type="button"
          className="native-agent-settings-trigger"
          aria-label={nls.localize('rockit/agentChat/modelAndReasoning', 'Model and reasoning level') + ': ' + label}
          aria-haspopup="dialog"
          aria-expanded={this.state.open}
          title={label}
          disabled={disabled}
          onClick={() => this.state.open ? this.closeMenu() : this.openMenu()}
        >
          <span className="native-agent-settings-name">{label}</span>
        </button>
        {this.state.open && !disabled ? ReactDOM.createPortal(
          <div
            ref={(element) => { this.menu = element }}
            className={`native-agent-settings-menu${this.state.expanded ? ' expanded' : ''}`}
            role="dialog"
            aria-label={nls.localize('rockit/agentChat/modelAndReasoning', 'Model and reasoning level')}
            style={menuStyle}
          >
            <div className="native-agent-settings-content">
            {model ? (
              <div className="native-agent-settings-column native-agent-settings-models">
                <div className="native-agent-settings-heading-row">
                  <div className="native-agent-settings-heading">{nls.localize('rockit/agentChat/model', 'Model')}</div>
                  <button
                    type="button"
                    className="native-agent-settings-size-toggle"
                    aria-label={this.state.expanded
                      ? nls.localize('rockit/agentChat/compactModelList', 'Compact model selector')
                      : nls.localize('rockit/agentChat/expandModelList', 'Expand model selector')}
                    title={this.state.expanded
                      ? nls.localize('rockit/agentChat/compactModelList', 'Compact model selector')
                      : nls.localize('rockit/agentChat/expandModelList', 'Expand model selector')}
                    aria-pressed={this.state.expanded}
                    onClick={() => this.setState({ expanded: !this.state.expanded })}
                  >
                    <span className={`codicon ${this.state.expanded ? 'codicon-screen-normal' : 'codicon-link-external'}`} aria-hidden="true" />
                  </button>
                </div>
                <input
                  ref={(element) => { this.searchInput = element }}
                  className="native-agent-settings-search"
                  type="search"
                  value={this.state.query}
                  placeholder={nls.localize('rockit/agentChat/searchModels', 'Search models')}
                  aria-label={nls.localize('rockit/agentChat/searchModels', 'Search models')}
                  onChange={(event) => this.setState({ query: event.currentTarget.value })}
                />
                <div className="native-agent-settings-options">
                  {visibleModels?.map((entry) => (
                    <button key={entry.value} type="button"
                      className={`native-agent-settings-option${entry.value === model.currentValue ? ' selected' : ''}`}
                      disabled={changingModel}
                      title={entry.name}
                      onClick={() => {
                        if (entry.value !== model.currentValue) onModelChange(entry.value)
                        this.closeMenu(true)
                      }}>
                      <span>{entry.name}</span>
                      {entry.value === model.currentValue ? <span aria-hidden="true">✓</span> : undefined}
                    </button>
                  ))}
                  {visibleModels?.length === 0 ? (
                    <div className="native-agent-settings-empty">
                      {nls.localize('rockit/agentChat/noMatchingModels', 'No matching models')}
                    </div>
                  ) : undefined}
                </div>
              </div>
            ) : undefined}
            {effort ? (
              <div className="native-agent-settings-column native-agent-settings-efforts">
                <div className="native-agent-settings-heading">{nls.localize('rockit/agentChat/reasoningLevel', 'Reasoning level')}</div>
                <div className="native-agent-settings-options">
                  {effort.options.map((entry) => (
                    <button key={entry.value} type="button"
                      className={`native-agent-settings-option${entry.value === effort.currentValue ? ' selected' : ''}`}
                      disabled={changingEffort || changingModel}
                      title={entry.value === 'default'
                        ? nls.localize('rockit/agentChat/automaticReasoning', 'The model provider chooses the reasoning level')
                        : entry.name}
                      onClick={() => {
                        if (entry.value !== effort.currentValue) onEffortChange(entry.value)
                        this.closeMenu(true)
                      }}>
                      <span>{entry.name}</span>
                      {entry.value === effort.currentValue ? <span aria-hidden="true">✓</span> : undefined}
                    </button>
                  ))}
                </div>
              </div>
            ) : undefined}
            </div>
          </div>
        , document.body) : undefined}
      </div>
    )
  }
}

type NativeChatHistoryPick = QuickPickItem & (
  | {
      kind: 'clear-all'
      sessions: NativeChatSessionIndex[]
    }
  | {
      kind: 'session'
      session: NativeChatSessionIndex
    }
)

function localizeNativeAgentServiceMessage(message: string): string {
  const normalized = message.trim()
  const exact: Record<string, string> = {
    'Cannot send to a closed Claude session.': nls.localize(
      'rockit/agentChat/closedClaudeSession',
      'Cannot send to a closed Claude session.',
    ),
    'Codex executable not found in PATH.': nls.localize(
      'rockit/agentChat/codexExecutableNotFound',
      'Codex executable not found in PATH.',
    ),
    'Codex app-server did not return a thread id.': nls.localize(
      'rockit/agentChat/codexThreadIdMissing',
      'Codex app-server did not return a thread id.',
    ),
    'Claude is still working on the previous message.': nls.localize(
      'rockit/agentChat/claudeStillWorking',
      'Claude is still working on the previous message.',
    ),
    'The native agent is still working on the previous message.': nls.localize(
      'rockit/agentChat/agentStillWorking',
      'The native agent is still working on the previous message.',
    ),
    'Stopped.': nls.localize('rockit/agentChat/stopped', 'Stopped.'),
    'Codex runtime error': nls.localize(
      'rockit/agentChat/codexRuntimeError',
      'Codex runtime error',
    ),
    'Claude turn failed.': nls.localize(
      'rockit/agentChat/claudeTurnFailed',
      'Claude turn failed.',
    ),
    'JSON-RPC process disposed': nls.localize(
      'rockit/agentChat/jsonRpcDisposed',
      'JSON-RPC process was disposed.',
    ),
  }
  if (exact[normalized]) {
    return exact[normalized]
  }

  const unknownSession = normalized.match(/^Unknown native agent session: (.+)$/)
  if (unknownSession) {
    return nls.localize(
      'rockit/agentChat/unknownSession',
      'Unknown native agent session: {0}',
      unknownSession[1],
    )
  }

  const codexExit = normalized.match(
    /^Codex app-server exited \(code=(.+), signal=(.+)\)\.$/,
  )
  if (codexExit) {
    return nls.localize(
      'rockit/agentChat/codexAppServerExited',
      'Codex app-server exited (code={0}, signal={1}).',
      codexExit[1],
      codexExit[2],
    )
  }

  const jsonRpcExit = normalized.match(
    /^JSON-RPC process exited \(code=(.+), signal=(.+)\)$/,
  )
  if (jsonRpcExit) {
    return nls.localize(
      'rockit/agentChat/jsonRpcExited',
      'JSON-RPC process exited (code={0}, signal={1}).',
      jsonRpcExit[1],
      jsonRpcExit[2],
    )
  }

  return message
}

class NativeAgentChatView extends React.Component<
  NativeAgentChatViewProps,
  NativeAgentChatViewState,
  boolean
> {
  override state: NativeAgentChatViewState = {
    draft: '',
    sending: false,
    signingIn: false,
    changingModel: false,
    changingEffort: false,
  }

  protected messagesElement: HTMLDivElement | undefined
  protected followChatEnd = true
  protected scrollFrame: number | undefined
  protected autoScrollPending = false
  protected promptHistoryIndex: number | undefined
  protected draftBeforeHistory = ''
  protected readonly markdown = this.createMarkdownRenderer()

  protected createMarkdownRenderer(): MarkdownIt {
    const markdown = new MarkdownIt({
      breaks: true,
      html: false,
      linkify: true,
    })
    const defaultLinkOpen =
      markdown.renderer.rules.link_open ??
      ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options))
    markdown.renderer.rules.link_open = (tokens, idx, options, env, self) => {
      const token = tokens[idx]
      token.attrSet('target', '_blank')
      token.attrSet('rel', 'noopener noreferrer')
      return defaultLinkOpen(tokens, idx, options, env, self)
    }
    return markdown
  }

  override componentDidMount(): void {
    this.scrollChatToBottomSoon(true)
  }

  override getSnapshotBeforeUpdate(): boolean {
    return this.shouldFollowChatEnd()
  }

  override componentDidUpdate(
    _prevProps: Readonly<NativeAgentChatViewProps>,
    _prevState: Readonly<NativeAgentChatViewState>,
    shouldFollow: boolean,
  ): void {
    if (shouldFollow) {
      this.scrollChatToBottomSoon(true)
    }
  }

  override render(): React.ReactNode {
    const { cwd, provider, session } = this.props
    const { draft, sending } = this.state
    const workspaceLabel = this.getWorkspaceLabel(cwd)
    const providerLabel = NATIVE_AGENT_PROVIDER_LABELS[provider]
    const timeline = session
      ? this.buildTimeline(visibleNativeAgentMessages(session, this.props.optimisticMessages))
      : []
    const working = nativeAgentWorkingState(session, this.props.optimisticMessages, sending)
    const streamingAssistantId = activeStreamingAssistantId(session, this.props.optimisticMessages)
    const lastUserIndex = timeline.map((item) => item.type === 'message' && item.message.role === 'user').lastIndexOf(true)
    const currentAssistantTurn = timeline.slice(lastUserIndex + 1).find((item) => item.type === 'assistant-turn')
    const workingTurnId = working.show && currentAssistantTurn?.type === 'assistant-turn'
      ? currentAssistantTurn.id : undefined
    return (
      <div className="native-agent-chat-shell">
        <div className="native-agent-chat-header">
          <div className="native-agent-chat-header-main">
            <div className={`native-agent-provider-icon provider-${provider}`} aria-hidden="true">
              {this.renderProviderIcon(provider)}
            </div>
            <div className="native-agent-chat-title-group">
              <div className="native-agent-chat-title">{workspaceLabel}</div>
              <div className="native-agent-chat-cwd">
                {nls.localize(
                  'rockit/agentChat/providerSession',
                  '{0} session',
                  providerLabel,
                )}
              </div>
            </div>
          </div>
          <div className="native-agent-chat-header-actions">
            <button
              type="button"
              className="native-agent-copy-chat"
              title={nls.localize(
                'rockit/agentChat/showPreviousChats',
                'Show previous chats',
              )}
              onClick={this.handleShowHistory}
            >
              {nls.localize('rockit/agentChat/history', 'History')}
            </button>
            <button
              type="button"
              className="native-agent-copy-chat"
              title={nls.localize(
                'rockit/agentChat/copyTranscript',
                'Copy full chat transcript',
              )}
              disabled={!timeline.length}
              onClick={this.handleCopyChat}
            >
              {nls.localize('rockit/agentChat/copy', 'Copy')}
            </button>
            <div className={`native-agent-chat-status status-${this.props.startupError ? 'error' : session?.status ?? 'starting'}`}>
              {this.props.startupError
                ? nls.localize('rockit/agentChat/statusError', 'Error')
                : this.localizeSessionStatus(session?.status ?? 'starting')}
            </div>
          </div>
        </div>
        <div
          className="native-agent-chat-messages"
          ref={this.setMessagesElement}
          onScroll={this.handleMessagesScroll}
          onWheel={this.handleMessagesWheel}
        >
          {timeline.length ? (
            timeline.map((item) => this.renderTimelineItem(
              item,
              streamingAssistantId,
              item.type === 'assistant-turn' && item.id === workingTurnId ? working : undefined,
            ))
          ) : (
            <div className="native-agent-chat-empty" role={this.props.startupMessage ? 'status' : undefined}>
              {this.props.startupMessage && !this.props.startupError
                ? <span className="native-agent-startup-spinner" aria-hidden="true" />
                : undefined}
              <span>{this.props.startupMessage ?? nls.localize(
                'rockit/agentChat/emptyPrompt',
                'Ask the agent to curate, validate, or explain this RO-Crate.',
              )}</span>
            </div>
          )}
          {working.show && !workingTurnId ? (
            <div className="native-agent-message role-assistant native-agent-pending-response" role="status">
              <div className="native-agent-message-role">{this.localizeMessageRole('assistant')}</div>
              {this.renderWorkingState(this.workingLabel(working))}
            </div>
          ) : undefined}
        </div>
        {this.renderPermissionCard(session?.pendingPermission, session?.id)}
        {this.renderSignInCard(session)}
        <form className="native-agent-chat-composer" onSubmit={this.handleSubmit}>
          <textarea
            value={draft}
            placeholder={nls.localize(
              'rockit/agentChat/promptPlaceholder',
              'Ask about this RO-Crate...',
            )}
            title={nls.localize('rockit/agentChat/sendShortcut', 'Enter to send · Shift+Enter for a new line')}
            onChange={this.handleDraftChange}
            onKeyDown={this.handleKeyDown}
            disabled={!session || sending || session.readOnly}
          />
          <div className="native-agent-chat-actions">
            {session?.model || session?.effort || this.props.modelOptionsLoading ? (
              <AgentModelSettingsPicker
                model={session?.model}
                effort={session?.effort}
                loading={this.props.modelOptionsLoading}
                disabled={!session?.model && !session?.effort || session?.status === 'running' || !!session?.readOnly}
                changingModel={this.state.changingModel}
                changingEffort={this.state.changingEffort}
                onModelChange={(value) => void this.handleModelChange(value)}
                onEffortChange={(value) => void this.handleEffortChange(value)}
              />
            ) : undefined}
            <div className="native-agent-send-actions">
              {session?.status === 'running' ? (
                <button
                  type="button"
                  className="native-agent-send-button is-stop"
                  aria-label={nls.localize('rockit/agentChat/stopResponse', 'Stop response')}
                  title={nls.localize('rockit/agentChat/stopResponse', 'Stop response')}
                  onClick={this.handleCancel}
                >
                  <span className="native-agent-stop-symbol" aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="submit"
                  className="native-agent-send-button is-send"
                  aria-label={nls.localize('rockit/agentChat/send', 'Send')}
                  title={nls.localize('rockit/agentChat/sendShortcut', 'Enter to send · Shift+Enter for a new line')}
                  disabled={!session || !draft.trim() || sending || session.readOnly || this.state.signingIn}
                >
                  <span className="codicon codicon-arrow-up" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        </form>
      </div>
    )
  }

  /**
   * One generic permission surface for every provider: the agent's own
   * request context and options as buttons plus an explicit decline.
   * Nothing is ever approved without the user's click, and every answer
   * carries the request's own RocKIT token plus the id of the session that
   * owns this card, so a click on a stale card cannot answer a newer
   * request or a different chat's session.
   */
  protected renderPermissionCard(
    permission: NativeAgentSession['pendingPermission'],
    sessionId: string | undefined,
  ): React.ReactNode {
    if (!permission || sessionId === undefined) {
      return undefined
    }
    return (
      <div className="native-agent-permission-card">
        <div className="native-agent-permission-title">{permission.title}</div>
        {permission.description ? (
          <div className="native-agent-permission-description">{permission.description}</div>
        ) : undefined}
        <div className="native-agent-permission-options">
          {permission.options.map((option) => (
            <button
              key={option.optionId}
              type="button"
              className={`native-agent-permission-option kind-${option.kind}`}
              onClick={() =>
                this.props.onRespondToPermission(sessionId, permission.requestId, option.optionId)
              }
            >
              {option.name}
            </button>
          ))}
          <button
            type="button"
            className="native-agent-permission-option native-agent-permission-decline"
            onClick={() => this.props.onRespondToPermission(sessionId, permission.requestId)}
          >
            {nls.localize('rockit/agentChat/permissionDecline', 'Decline')}
          </button>
        </div>
      </div>
    )
  }

  /**
   * Offers the standard ACP in-chat sign-in after a credentials error. The
   * agent runs its own browser-driven flow (for the bundled Codex adapter:
   * the ChatGPT sign-in page); no credential is typed into or stored by
   * RocKIT.
   */
  protected renderSignInCard(session: NativeAgentSession | undefined): React.ReactNode {
    if (
      !session ||
      session.status !== 'error' ||
      !looksLikeNativeAuthFailure(session.lastError) ||
      session.pendingPermission
    ) {
      return undefined
    }
    return (
      <div className="native-agent-permission-card native-agent-signin-card">
        <div className="native-agent-permission-title">
          {nls.localize(
            'rockit/agentChat/signInTitle',
            'Sign in to {0}',
            NATIVE_AGENT_PROVIDER_LABELS[this.props.provider],
          )}
        </div>
        <div className="native-agent-permission-options">
          <button
            type="button"
            className="native-agent-permission-option native-agent-signin-button"
            disabled={this.state.signingIn}
            onClick={() => void this.handleSignIn(session.id)}
          >
            {this.state.signingIn
              ? nls.localize('rockit/agentChat/signingIn', 'Signing in…')
              : nls.localize('rockit/agentChat/signIn', 'Sign in')}
          </button>
        </div>
      </div>
    )
  }

  protected readonly handleSignIn = (sessionId: string): void => {
    if (this.state.signingIn) {
      return
    }
    this.setState({ signingIn: true })
    // The session that owns the sign-in card, captured at click time: a
    // stale click after a chat switch signs in (or is rejected for) that
    // session, never whichever session is currently open.
    void this.props
      .onSignIn(sessionId)
      .catch(() => undefined)
      .finally(() => this.setState({ signingIn: false }))
  }

  protected localizeSessionStatus(status: string): string {
    const labels: Record<string, string> = {
      starting: nls.localize('rockit/agentChat/statusStarting', 'starting'),
      ready: nls.localize('rockit/agentChat/statusReady', 'ready'),
      running: nls.localize('rockit/agentChat/statusRunning', 'running'),
      error: nls.localize('rockit/agentChat/statusError', 'error'),
      closed: nls.localize('rockit/agentChat/statusClosed', 'closed'),
    }
    return labels[status] ?? status
  }

  protected localizeMessageRole(role: string): string {
    const labels: Record<string, string> = {
      user: nls.localize('rockit/agentChat/roleUser', 'user'),
      assistant: nls.localize('rockit/agentChat/roleAssistant', 'assistant'),
      activity: nls.localize('rockit/agentChat/roleActivity', 'activity'),
      error: nls.localize('rockit/agentChat/roleError', 'error'),
    }
    return labels[role] ?? role
  }

  protected localizeActivityStatus(status: NativeAgentActivityStatus): string {
    const labels: Record<NativeAgentActivityStatus, string> = {
      running: nls.localize('rockit/agentChat/activityRunning', 'running'),
      done: nls.localize('rockit/agentChat/activityDone', 'done'),
      fail: nls.localize('rockit/agentChat/activityFailed', 'failed'),
    }
    return labels[status]
  }

  protected buildTimeline(messages: NativeAgentMessage[]): NativeAgentTimelineItem[] {
    // See native-chat-view-model.ts: system messages stay hidden technical
    // chatter unless marked as user-facing notices (the read-only reason,
    // the new-provider-session note).
    return buildNativeAgentTimeline(messages)
  }

  protected renderTimelineItem(
    item: NativeAgentTimelineItem,
    streamingAssistantId?: string,
    working?: NativeAgentWorkingState,
  ): React.ReactNode {
    if (item.type === 'notice') {
      return this.renderNotice(item.message)
    }
    if (item.type === 'message') {
      return this.renderMessage(item.message, streamingAssistantId)
    }
    const streaming = item.assistants.some((message) => message.id === streamingAssistantId)
    return (
      <div
        key={item.id}
        className={`native-agent-message role-assistant${streaming ? ' is-streaming' : ''}`}
      >
        <div className="native-agent-message-role">
          {this.localizeMessageRole('assistant')}
        </div>
        {item.assistants
          .filter((message) => message.text || message.details?.length)
          .map((message) => (
            <div key={message.id} className="native-agent-assistant-part">
              {this.renderMessageBody(message)}
            </div>
          ))}
        {streaming || working?.show ? (
          <div className="native-agent-assistant-working" role="status">
            {this.renderWorkingState(streaming ? undefined : this.workingLabel(working!))}
          </div>
        ) : undefined}
        {this.renderActivityTrail(item.activities)}
      </div>
    )
  }

  protected renderMessage(message: NativeAgentMessage, streamingAssistantId?: string): React.ReactNode {
    const streaming = message.role === 'assistant' && message.id === streamingAssistantId
    return (
      <div
        key={message.id}
        className={`native-agent-message role-${message.role}${streaming ? ' is-streaming' : ''}`}
      >
        <div className="native-agent-message-role">
          {this.localizeMessageRole(message.role)}
        </div>
        {this.renderMessageBody(message)}
      </div>
    )
  }

  /**
   * One user-facing notice in the timeline: the actionable reason a chat
   * is read-only, or the note that a new provider session continues an
   * earlier transcript. Plain text only — the technical system chatter
   * around these notices stays out of the timeline entirely.
   */
  protected renderNotice(message: NativeAgentMessage): React.ReactNode {
    const paragraphs = message.text
      .replace(/\r\n/g, '\n')
      .split(/\n+/)
      .map((paragraph) => paragraph.trim())
      .filter(Boolean)
    return (
      <div
        key={message.id}
        className={`native-agent-notice notice-${message.notice ?? 'generic'}`}
      >
        {paragraphs.map((paragraph, index) => (
          <p key={index}>{paragraph}</p>
        ))}
      </div>
    )
  }

  protected renderMessageBody(message: NativeAgentMessage): React.ReactNode {
    if (!message.text && !message.details?.length) {
      return undefined
    }

    return (
      <div className="native-agent-message-content">
        {this.renderMarkdown(message)}
        {this.renderDetails(message)}
      </div>
    )
  }

  protected renderWorkingState(label?: string): React.ReactNode {
    return (
      <div className="native-agent-working">
        <span>{label ?? nls.localize('rockit/agentChat/working', 'Working')}</span>
        <span className="native-agent-dots" aria-hidden="true">
          <span />
          <span />
          <span />
        </span>
        <div className="native-agent-progress" />
      </div>
    )
  }

  protected workingLabel(working: NativeAgentWorkingState): string | undefined {
    if (!working.action) {
      return undefined
    }
    const name = this.formatToolName(working.action.name)
    return working.action.status === 'running'
      ? nls.localize('rockit/agentChat/currentAction', 'Current action: {0}', name)
      : undefined
  }

  protected renderActivityTrail(
    activities: NativeAgentMessage[],
  ): React.ReactNode {
    if (!activities.length) {
      return undefined
    }
    const displayActivities = this.buildActivityDisplay(activities)
    if (!displayActivities.length) {
      return undefined
    }
    const errors = displayActivities.filter(
      (activity) => activity.message.role === 'error' || activity.status === 'fail',
    ).length
    return (
      <details
        className="native-agent-activity-trail"
        open={this.props.activityExpanded}
        onToggle={this.handleActivityTrailToggle}
      >
        <summary>
          <span className="native-agent-activity-summary-main">
            <span>{nls.localize('rockit/agentChat/activity', 'Agent activity')}</span>
          </span>
          <span className="native-agent-activity-count">
            {displayActivities.length}
            {errors
              ? nls.localize('rockit/agentChat/errorCount', ', {0} errors', errors)
              : ''}
          </span>
        </summary>
        <div className="native-agent-activity-list">
          {displayActivities.map((activity) => (
            <div
              key={activity.message.id}
              className={`native-agent-activity-row role-${activity.message.role}`}
            >
              <div className="native-agent-activity-title">
                <span>{activity.label}</span>
                {activity.status ? (
                  <span className={`native-agent-activity-status status-${activity.status}`}>
                    {this.localizeActivityStatus(activity.status)}
                  </span>
                ) : undefined}
              </div>
              {this.renderDetails(activity.message)}
            </div>
          ))}
        </div>
      </details>
    )
  }

  protected buildActivityDisplay(
    activities: NativeAgentMessage[],
  ): NativeAgentActivityDisplay[] {
    const displayActivities: NativeAgentActivityDisplay[] = []
    const toolRowsByUseId = new Map<string, NativeAgentActivityDisplay>()
    let latestToolRow: NativeAgentActivityDisplay | undefined

    for (const activity of activities) {
      if (activity.text.endsWith(' output') && activity.details?.some((detail) =>
        detail.title.toLowerCase() === 'stderr' && isAcpProtocolFrame(detail.text.trim()),
      )) {
        continue
      }
      const raw = activity.text.trim()
      const toolMatch = raw.match(/^Tool:\s*(.+)$/)
      if (toolMatch) {
        const rawToolName = toolMatch[1].trim()
        const label = this.formatToolName(rawToolName)
        const toolUseId = this.getToolUseId(activity)
        const status = this.getToolActivityStatus(activity) ?? 'running'
        const display = {
          message: this.withToolIdentityDetails(activity, label, rawToolName),
          label,
          rawToolName,
          status,
        }
        displayActivities.push(display)
        latestToolRow = display
        if (toolUseId) {
          toolRowsByUseId.set(toolUseId, display)
        }
        continue
      }

      const resultMatch = raw.match(/^Tool result(?<failed>\s+failed)?$/)
      if (resultMatch) {
        const result = this.getToolResult(activity)
        const toolRow = (result.toolUseId ? toolRowsByUseId.get(result.toolUseId) : undefined) ?? latestToolRow
        if (toolRow) {
          toolRow.status = result.failed ? 'fail' : 'done'
          toolRow.message = this.mergeActivityDetails(toolRow.message, activity.details)
          continue
        }
        if (result.toolName) {
          const label = this.formatToolName(result.toolName)
          displayActivities.push({
            message: this.withToolIdentityDetails(activity, label, result.toolName),
            label,
            rawToolName: result.toolName,
            status: result.failed ? 'fail' : 'done',
          })
          continue
        }
        if (!result.failed) {
          continue
        }
      }

      const label = this.formatActivityTitle(activity)
      displayActivities.push({ message: activity, label })
    }

    return displayActivities
  }

  protected withToolIdentityDetails(
    activity: NativeAgentMessage,
    label: string,
    rawToolName: string,
  ): NativeAgentMessage {
    return {
      ...activity,
      details: [
        {
          title: nls.localize('rockit/agentChat/tool', 'Tool'),
          text: JSON.stringify({ label, toolName: rawToolName }, null, 2),
          language: 'json',
        },
        ...(activity.details ?? []),
      ],
    }
  }

  protected mergeActivityDetails(
    activity: NativeAgentMessage,
    details: NativeAgentMessageDetail[] | undefined,
  ): NativeAgentMessage {
    if (!details?.length) {
      return activity
    }
    return {
      ...activity,
      details: [...(activity.details ?? []), ...details],
    }
  }

  protected getToolUseId(activity: NativeAgentMessage): string | undefined {
    for (const detail of activity.details ?? []) {
      const value = this.parseDetailJson(detail)
      const toolUseId = value?.toolUseId ?? value?.id
      if (typeof toolUseId === 'string') {
        return toolUseId
      }
    }
    return undefined
  }

  protected getToolResult(activity: NativeAgentMessage): {
    toolName?: string
    toolUseId?: string
    failed: boolean
  } {
    let failed = activity.text.includes('failed')
    let toolName: string | undefined
    let toolUseId: string | undefined
    for (const detail of activity.details ?? []) {
      const value = this.parseDetailJson(detail)
      if (typeof value?.toolName === 'string') {
        toolName = value.toolName
      }
      if (typeof value?.toolUseId === 'string') {
        toolUseId = value.toolUseId
      }
      if (typeof value?.isError === 'boolean') {
        failed = value.isError
      } else if (typeof value?.is_error === 'boolean') {
        failed = value.is_error
      }
    }
    return { toolName, toolUseId, failed }
  }

  protected getToolActivityStatus(
    activity: NativeAgentMessage,
  ): NativeAgentActivityStatus | undefined {
    for (const detail of activity.details ?? []) {
      const value = this.parseDetailJson(detail)
      const status = String(value?.status ?? value?.result?.status ?? '').toLowerCase()
      if (status === 'completed' || status === 'success' || status === 'succeeded') {
        return 'done'
      }
      if (status === 'failed' || status === 'error' || status === 'cancelled') {
        return 'fail'
      }
      if (status === 'running' || status === 'in_progress') {
        return 'running'
      }
    }
    return undefined
  }

  protected parseDetailJson(detail: NativeAgentMessageDetail): any | undefined {
    if (detail.language !== 'json') {
      return undefined
    }
    try {
      return JSON.parse(detail.text)
    } catch {
      return undefined
    }
  }

  protected readonly handleActivityTrailToggle = (
    event: React.SyntheticEvent<HTMLDetailsElement>,
  ): void => {
    if (event.currentTarget !== event.target) {
      return
    }
    this.props.onActivityExpandedChange(event.currentTarget.open)
  }

  protected formatActivityTitle(activity: NativeAgentMessage | undefined): string {
    if (!activity) {
      return ''
    }
    if (activity.role === 'error') {
      return nls.localize(
        'rockit/agentChat/errorWithMessage',
        'Error: {0}',
        localizeNativeAgentServiceMessage(activity.text),
      )
    }
    const raw = activity.text.trim()
    const toolMatch = raw.match(/^Tool:\s*(.+)$/)
    if (toolMatch) {
      return this.formatToolName(toolMatch[1])
    }
    const commandMatch = raw.match(/^Command:\s*(.+)$/)
    if (commandMatch) {
      return nls.localize(
        'rockit/agentChat/commandWithName',
        'Command: {0}',
        commandMatch[1],
      )
    }
    const known: Record<string, string> = {
      'Codex runtime output': nls.localize(
        'rockit/agentChat/codexRuntimeOutput',
        'Codex runtime output',
      ),
      'Claude runtime output': nls.localize(
        'rockit/agentChat/claudeRuntimeOutput',
        'Claude runtime output',
      ),
      'Codex run stopped': nls.localize(
        'rockit/agentChat/codexRunStopped',
        'Codex run stopped',
      ),
      'Command output': nls.localize(
        'rockit/agentChat/commandOutput',
        'Command output',
      ),
      'Tool result': nls.localize('rockit/agentChat/toolResult', 'Tool result'),
      'Tool result failed': nls.localize(
        'rockit/agentChat/toolResultFailed',
        'Tool result failed',
      ),
      'Claude session initialized': nls.localize(
        'rockit/agentChat/claudeSessionInitialized',
        'Claude session initialized',
      ),
      'Claude run summary': nls.localize(
        'rockit/agentChat/claudeRunSummary',
        'Claude run summary',
      ),
    }
    if (known[raw]) {
      return known[raw]
    }
    return raw
  }

  protected formatToolName(rawName: string): string {
    const normalized = rawName
      .trim()
      .replace(/^mcp\.[^.]+\./i, '')
      .replace(/^mcp__/, '')
      .replace(/^mcp_/, '')
      .replace(/^rocrate__/, '')
      .replace(/^rocrate_/, '')
    const known: Record<string, string> = {
      apply_changes: nls.localize('rockit/agentChat/toolApplyChanges', 'Apply RO-Crate changes'),
      get_rocrate_context: nls.localize('rockit/agentChat/toolReadContext', 'Read RO-Crate context'),
      download_url: nls.localize('rockit/agentChat/toolDownloadUrl', 'Download source URL'),
      read_crate: nls.localize('rockit/agentChat/toolReadCrate', 'Read RO-Crate'),
      search: nls.localize('rockit/agentChat/toolSearch', 'Search web evidence'),
      validate_crate: nls.localize('rockit/agentChat/toolValidate', 'Validate RO-Crate'),
      write_crate_atomic: nls.localize('rockit/agentChat/toolWrite', 'Write RO-Crate'),
      suggest_context_terms: nls.localize('rockit/agentChat/toolSuggestContext', 'Suggest context terms'),
      suggest_properties: nls.localize('rockit/agentChat/toolSuggestProperties', 'Suggest properties'),
      suggest_types: nls.localize('rockit/agentChat/toolSuggestTypes', 'Suggest types'),
      upload_rocrate_to_dataverse: nls.localize('rockit/agentChat/toolUploadDataverse', 'Upload RO-Crate to Dataverse'),
      adopt_pending_dataverse_rocrate: nls.localize('rockit/agentChat/toolUseDataverse', 'Use Dataverse-updated RO-Crate'),
      update_profile_conforms_to: nls.localize('rockit/agentChat/toolUpdateProfile', 'Update RO-Crate profile'),
      set_agent_session_context: nls.localize('rockit/agentChat/toolSetSessionContext', 'Set Agent Session Context'),
      read_agent_workflow_doc: nls.localize('rockit/agentChat/toolReadWorkflowDoc', 'Read Agent Workflow Doc'),
      open_aroma_for_local_file: nls.localize('rockit/agentChat/toolOpenLocalFile', 'Open Local File in AROMA'),
      list_remote_templates: nls.localize('rockit/agentChat/toolListKnownSchemas', 'List Remote Templates'),
      list_remote_template_tree: nls.localize('rockit/agentChat/toolListRemoteSchemas', 'List Remote Template Tree'),
      import_remote_template: nls.localize('rockit/agentChat/toolImportKnownSchema', 'Import Remote Template'),
      list_metadata_profiles: nls.localize('rockit/agentChat/toolListProfiles', 'List Metadata Profiles'),
      import_metadata_profile: nls.localize('rockit/agentChat/toolImportProfile', 'Import Metadata Profile'),
      delete_metadata_profile: nls.localize('rockit/agentChat/toolDeleteProfile', 'Delete Metadata Profile'),
      download_rocrate_from_dataverse: nls.localize('rockit/agentChat/toolDownloadDataverse', 'Download RO-Crate from Dataverse'),
      create_default_rocrate: nls.localize('rockit/agentChat/toolCreateDefaultCrate', 'Create Default RO-Crate'),
      list_schema_registry: nls.localize('rockit/agentChat/toolListSchemaRegistry', 'List Schema Registry'),
      register_schema: nls.localize('rockit/agentChat/toolRegisterSchema', 'Register Schema'),
      list_types: nls.localize('rockit/agentChat/toolListTypes', 'List Types'),
      get_type_details: nls.localize('rockit/agentChat/toolGetTypeDetails', 'Get Type Details'),
      list_properties_for_type: nls.localize('rockit/agentChat/toolListProperties', 'List Properties for Type'),
      get_property_details: nls.localize('rockit/agentChat/toolGetPropertyDetails', 'Get Property Details'),
      resolve_metadata_profile: nls.localize('rockit/agentChat/toolResolveProfileSchema', 'Resolve Metadata Profile'),
      prepare_remote_profile_payload: nls.localize('rockit/agentChat/toolPrepareProfilePayload', 'Prepare Remote Profile Payload'),
      create_profile_context: nls.localize('rockit/agentChat/toolCreateProfileContext', 'Create Profile Context'),
      get_profile_context_info: nls.localize('rockit/agentChat/toolGetProfileContext', 'Get Profile Context Info'),
      delete_profile_context: nls.localize('rockit/agentChat/toolDeleteProfileContext', 'Delete Profile Context'),
    }
    if (known[normalized]) {
      return known[normalized]
    }
    return normalized
      .split(/[_\s-]+/)
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ')
  }

  protected renderMarkdown(message: NativeAgentMessage): React.ReactNode {
    const html = this.formatRenderedHtml(this.markdown.render(this.formatMessageText(message)))
    return (
      <div
        className="native-agent-markdown"
        onClick={this.handleMarkdownClick}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    )
  }

  protected renderDetails(message: NativeAgentMessage): React.ReactNode {
    if (!message.details?.length) {
      return undefined
    }
    return (
      <div className="native-agent-details">
        {message.details.map((detail, index) => (
          <details key={`${message.id}:detail:${index}`}>
            <summary>{this.localizeDetailTitle(detail.title)}</summary>
            <pre className={detail.language ? `language-${detail.language}` : undefined}>
              {detail.text}
            </pre>
          </details>
        ))}
      </div>
    )
  }

  protected localizeDetailTitle(title: string): string {
    const known: Record<string, string> = {
      tool: nls.localize('rockit/agentChat/tool', 'Tool'),
      'tool output': nls.localize('rockit/agentChat/toolOutput', 'Tool output'),
      'tool call': nls.localize('rockit/agentChat/toolCall', 'Tool call'),
      'tool input': nls.localize('rockit/agentChat/toolInput', 'Tool input'),
      'command details': nls.localize(
        'rockit/agentChat/commandDetails',
        'Command details',
      ),
      'cancel details': nls.localize(
        'rockit/agentChat/cancelDetails',
        'Cancel details',
      ),
      output: nls.localize('rockit/agentChat/output', 'Output'),
      stderr: nls.localize('rockit/agentChat/stderr', 'stderr'),
      'session details': nls.localize(
        'rockit/agentChat/sessionDetails',
        'Session details',
      ),
      'run details': nls.localize('rockit/agentChat/runDetails', 'Run details'),
    }
    return known[title.trim().toLowerCase()] ?? title
  }

  protected formatMessageText(message: NativeAgentMessage): string {
    let text = message.text.replace(/\r\n/g, '\n').trim()
    if (message.role === 'activity') {
      return this.formatActivityTitle(message)
    }
    if (message.role === 'error' || text === 'Stopped.') {
      text = localizeNativeAgentServiceMessage(text)
    }
    if (message.role === 'assistant') {
      text = this.protectMarkdownTables(
        text.replace(/([^\n])(\s*)(\|[^\n]*\|\s*\n\|[-:\s|]+\|)/g, '$1\n\n$3'),
      )
    }
    return text
  }

  protected protectMarkdownTables(text: string): string {
    return text
      .split('\n')
      .map((line) => (this.isMarkdownTableLine(line) ? line : this.formatAssistantProse(line)))
      .join('\n')
  }

  protected isMarkdownTableLine(line: string): boolean {
    return /^\s*\|.*\|\s*$/.test(line) || /^\s*\|[-:\s|]+\|\s*$/.test(line)
  }

  protected formatAssistantProse(text: string): string {
    return text
      .replace(/([^\s])(\s*)(📖\s*STEP\s+\d+:)/g, '$1\n\n$3')
      .replace(/([.!?])(?=[A-Z])/g, '$1\n\n')
      .replace(/([^\s])([✓✔])/g, '$1\n\n$2')
      .replace(/([✓✔])\s*/g, '$1 ')
      .replace(/\s+(?=(?:Now|Next|Then|Finally)\b)/g, '\n\n')
  }

  protected formatRenderedHtml(html: string): string {
    const marked = html
      .replace(/(^|[>\s])(✓|✔)(?=\s|<|$)/g, '$1<span class="native-agent-check">$2</span>')
      .replace(/(^|[>\s])(✗|✘|✕|×)(?=\s|<|$)/g, '$1<span class="native-agent-cross">$2</span>')
    return this.linkEntityReferences(this.linkPlainUrls(marked))
  }

  protected linkPlainUrls(html: string): string {
    const template = document.createElement('template')
    template.innerHTML = html
    this.linkPlainUrlsInNode(template.content)
    return template.innerHTML
  }

  protected linkPlainUrlsInNode(node: Node): void {
    const children = Array.from(node.childNodes)
    for (const child of children) {
      if (child.nodeType === Node.TEXT_NODE) {
        this.replaceUrlTextNode(child as Text)
        continue
      }
      if (child.nodeType !== Node.ELEMENT_NODE) {
        continue
      }
      const element = child as Element
      if (element.closest('a, pre')) {
        continue
      }
      this.linkPlainUrlsInNode(element)
    }
  }

  protected replaceUrlTextNode(textNode: Text): void {
    const text = textNode.nodeValue ?? ''
    const urlPattern = /\bhttps?:\/\/[^\s<>"'`]+/gi
    const fragment = document.createDocumentFragment()
    let offset = 0
    let linked = false

    for (const match of text.matchAll(urlPattern)) {
      const rawUrl = match[0]
      const index = match.index ?? 0
      if (index > offset) {
        fragment.appendChild(document.createTextNode(text.slice(offset, index)))
      }

      const { href, suffix } = this.splitTrailingUrlPunctuation(rawUrl)
      if (href) {
        const link = document.createElement('a')
        link.href = href
        link.target = '_blank'
        link.rel = 'noopener noreferrer'
        link.textContent = href
        fragment.appendChild(link)
        linked = true
      }
      if (suffix) {
        fragment.appendChild(document.createTextNode(suffix))
      }
      offset = index + rawUrl.length
    }

    if (!linked) {
      return
    }
    if (offset < text.length) {
      fragment.appendChild(document.createTextNode(text.slice(offset)))
    }
    textNode.replaceWith(fragment)
  }

  protected splitTrailingUrlPunctuation(url: string): { href: string; suffix: string } {
    let href = url
    let suffix = ''
    while (/[.,;:)\]}]$/.test(href)) {
      suffix = href[href.length - 1] + suffix
      href = href.slice(0, -1)
    }
    return { href, suffix }
  }

  protected linkEntityReferences(html: string): string {
    if (!this.props.entityIds.length) {
      return html
    }
    const template = document.createElement('template')
    template.innerHTML = html
    const sortedEntityIds = [...this.props.entityIds].sort((a, b) => b.length - a.length)
    this.linkEntityReferencesInNode(template.content, sortedEntityIds)
    return template.innerHTML
  }

  protected linkEntityReferencesInNode(node: Node, entityIds: string[]): void {
    const children = Array.from(node.childNodes)
    for (const child of children) {
      if (child.nodeType === Node.TEXT_NODE) {
        this.replaceEntityTextNode(child as Text, entityIds)
        continue
      }
      if (child.nodeType !== Node.ELEMENT_NODE) {
        continue
      }
      const element = child as Element
      if (element.closest('a')) {
        continue
      }
      this.linkEntityReferencesInNode(element, entityIds)
    }
  }

  protected replaceEntityTextNode(textNode: Text, entityIds: string[]): void {
    const text = textNode.nodeValue ?? ''
    const fragment = document.createDocumentFragment()
    let offset = 0
    let linked = false

    while (offset < text.length) {
      const match = this.findNextEntityReference(text, offset, entityIds)
      if (!match) {
        break
      }
      if (match.index > offset) {
        fragment.appendChild(document.createTextNode(text.slice(offset, match.index)))
      }
      const link = document.createElement('a')
      link.href = '#'
      link.className = 'native-agent-entity-link'
      link.dataset.rocrateEntityId = match.entityId
      link.textContent = match.entityId
      fragment.appendChild(link)
      offset = match.index + match.entityId.length
      linked = true
    }

    if (!linked) {
      return
    }
    if (offset < text.length) {
      fragment.appendChild(document.createTextNode(text.slice(offset)))
    }
    textNode.replaceWith(fragment)
  }

  protected findNextEntityReference(
    text: string,
    offset: number,
    entityIds: string[],
  ): { entityId: string; index: number } | undefined {
    let best: { entityId: string; index: number } | undefined
    for (const entityId of entityIds) {
      const index = text.indexOf(entityId, offset)
      if (index < 0) {
        continue
      }
      if (entityId.length <= 2 && text.trim() !== entityId) {
        continue
      }
      if (!best || index < best.index || (index === best.index && entityId.length > best.entityId.length)) {
        best = { entityId, index }
      }
    }
    return best
  }

  protected readonly handleMarkdownClick = (event: React.MouseEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented) {
      return
    }
    const target = event.target as HTMLElement | null
    const link = target?.closest<HTMLAnchorElement>('a')
    if (!link) {
      return
    }
    const entityId = link.dataset.rocrateEntityId
    if (entityId) {
      event.preventDefault()
      event.stopPropagation()
      this.props.onSelectEntity(entityId)
      return
    }
    const href = link.getAttribute('href')?.trim()
    if (!href || !this.isExternalLink(href)) {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    this.props.onOpenLink(href)
  }

  protected isExternalLink(href: string): boolean {
    return /^(https?:|mailto:)/i.test(href)
  }

  protected readonly handleDraftChange = (event: React.ChangeEvent<HTMLTextAreaElement>): void => {
    this.setState({ draft: event.target.value })
  }

  protected readonly setMessagesElement = (element: HTMLDivElement | null): void => {
    this.messagesElement = element ?? undefined
    if (this.messagesElement && this.followChatEnd) {
      this.scrollChatToBottomSoon(true)
    }
  }

  protected readonly handleMessagesScroll = (): void => {
    if (this.autoScrollPending) {
      return
    }
    this.followChatEnd = this.isMessagesScrolledToBottom()
  }

  protected readonly handleMessagesWheel = (event: React.WheelEvent<HTMLDivElement>): void => {
    if (event.deltaY < 0) {
      this.autoScrollPending = false
      this.followChatEnd = false
      if (this.scrollFrame !== undefined) {
        window.cancelAnimationFrame(this.scrollFrame)
        this.scrollFrame = undefined
      }
    }
  }

  protected shouldFollowChatEnd(): boolean {
    return this.followChatEnd || this.isMessagesScrolledToBottom()
  }

  protected isMessagesScrolledToBottom(): boolean {
    const element = this.messagesElement
    if (!element) {
      return true
    }
    return element.scrollHeight - element.scrollTop - element.clientHeight <= 24
  }

  protected scrollChatToBottomSoon(force = false): void {
    if (this.scrollFrame !== undefined) {
      window.cancelAnimationFrame(this.scrollFrame)
    }
    this.autoScrollPending = force || this.followChatEnd
    this.scrollFrame = window.requestAnimationFrame(() => {
      this.scrollFrame = undefined
      const shouldScroll = this.autoScrollPending
      this.autoScrollPending = false
      if (shouldScroll && this.messagesElement) {
        this.messagesElement.scrollTop = this.messagesElement.scrollHeight
        this.followChatEnd = true
      }
    })
  }

  protected readonly handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'r') {
      event.preventDefault()
      void this.searchPromptHistory()
      return
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey &&
        !event.nativeEvent.isComposing && event.keyCode !== 229) {
      event.preventDefault()
      if (!event.repeat) void this.submitDraft()
      return
    }
    if (event.key === 'ArrowUp' && this.shouldNavigatePromptHistory(event.currentTarget, 'previous')) {
      event.preventDefault()
      this.navigatePromptHistory('previous')
      return
    }
    if (event.key === 'ArrowDown' && this.shouldNavigatePromptHistory(event.currentTarget, 'next')) {
      event.preventDefault()
      this.navigatePromptHistory('next')
    }
  }

  protected shouldNavigatePromptHistory(
    textarea: HTMLTextAreaElement,
    direction: 'previous' | 'next',
  ): boolean {
    if (!this.props.promptHistory.length) {
      return false
    }
    if (!this.state.draft.trim()) {
      return true
    }
    const cursor = textarea.selectionStart
    if (textarea.selectionStart !== textarea.selectionEnd) {
      return false
    }
    if (direction === 'previous') {
      return !textarea.value.slice(0, cursor).includes('\n')
    }
    return !textarea.value.slice(cursor).includes('\n')
  }

  protected navigatePromptHistory(direction: 'previous' | 'next'): void {
    const history = this.props.promptHistory
    if (!history.length) {
      return
    }
    if (this.promptHistoryIndex === undefined) {
      this.draftBeforeHistory = this.state.draft
      if (direction === 'next') {
        return
      }
      this.promptHistoryIndex = 0
      this.setState({ draft: history[0] })
      return
    }
    const nextIndex = direction === 'previous'
      ? Math.min(this.promptHistoryIndex + 1, history.length - 1)
      : this.promptHistoryIndex - 1
    if (nextIndex < 0) {
      this.promptHistoryIndex = undefined
      this.setState({ draft: this.draftBeforeHistory })
      return
    }
    this.promptHistoryIndex = nextIndex
    this.setState({ draft: history[nextIndex] })
  }

  protected readonly handleSubmit = (event: React.FormEvent): void => {
    event.preventDefault()
    void this.submitDraft()
  }

  protected readonly handleCancel = (): void => {
    this.props.onCancel()
  }

  protected readonly handleCopyChat = (): void => {
    this.props.onCopyChat()
  }

  protected readonly handleShowHistory = (): void => {
    this.props.onShowHistory()
  }

  protected readonly handleModelChange = async (modelId: string): Promise<void> => {
    const sessionId = this.props.session?.id
    if (!sessionId) return
    this.setState({ changingModel: true })
    try {
      await this.props.onSetModel(sessionId, modelId)
    } catch (error) {
      this.props.onError(error)
    } finally {
      this.setState({ changingModel: false })
    }
  }

  protected readonly handleEffortChange = async (effortId: string): Promise<void> => {
    const sessionId = this.props.session?.id
    if (!sessionId) return
    this.setState({ changingEffort: true })
    try {
      await this.props.onSetEffort(sessionId, effortId)
    } catch (error) {
      this.props.onError(error)
    } finally {
      this.setState({ changingEffort: false })
    }
  }

  protected async searchPromptHistory(): Promise<void> {
    const selected = await this.props.onSearchPromptHistory()
    if (selected !== undefined) {
      this.promptHistoryIndex = undefined
      this.draftBeforeHistory = ''
      this.setState({ draft: selected })
    }
  }

  protected getWorkspaceLabel(cwd: string): string {
    const segments = cwd.split(/[\\/]/).filter(Boolean)
    return segments[segments.length - 1] ?? cwd
  }

  protected renderProviderIcon(provider: NativeAgentProvider): React.ReactNode {
    if (provider === 'claude') {
      return (
        <svg viewBox="0 0 16 16" className="native-agent-provider-icon-svg">
          <path
            d="M6.96 15.2L7.184 14.208L7.44 12.928L7.648 11.904L7.84 10.64L7.952 10.224L7.936 10.192L7.856 10.208L6.896 11.52L5.44 13.488L4.288 14.704L4.016 14.816L3.536 14.576L3.584 14.128L3.856 13.744L5.44 11.712L6.4 10.448L7.024 9.728L7.008 9.632H6.976L2.752 12.384L2 12.48L1.664 12.176L1.712 11.68L1.872 11.52L3.136 10.64L6.288 8.88L6.336 8.72L6.288 8.64H6.128L5.6 8.608L3.808 8.56L2.256 8.496L0.736 8.416L0.352 8.336L0 7.856L0.032 7.616L0.352 7.408L0.816 7.44L1.824 7.52L3.344 7.616L4.448 7.68L6.08 7.856H6.336L6.368 7.744L6.288 7.68L6.224 7.616L4.64 6.56L2.944 5.44L2.048 4.784L1.568 4.448L1.328 4.144L1.232 3.472L1.664 2.992L2.256 3.04L2.4 3.072L2.992 3.536L4.256 4.512L5.92 5.744L6.16 5.936L6.272 5.872V5.824L6.16 5.648L5.264 4.016L4.304 2.352L3.872 1.664L3.76 1.248C3.7176 1.104 3.696 0.944 3.696 0.768L4.192 0.096L4.464 0L5.136 0.096L5.408 0.336L5.824 1.28L6.48 2.768L7.52 4.784L7.824 5.392L7.984 5.936L8.048 6.112H8.16V6.016L8.24 4.864L8.4 3.472L8.56 1.68L8.608 1.168L8.864 0.56L9.36 0.24L9.744 0.416L10.064 0.88L10.016 1.168L9.84 2.4L9.456 4.336L9.216 5.648H9.36L9.52 5.472L10.176 4.608L11.28 3.232L11.76 2.688L12.336 2.08L12.704 1.792H13.392L13.888 2.544L13.664 3.328L12.96 4.224L12.368 4.976L11.52 6.112L11.008 7.024L11.056 7.088H11.168L13.072 6.672L14.112 6.496L15.328 6.288L15.888 6.544L15.952 6.8L15.728 7.344L14.416 7.664L12.88 7.968L10.592 8.512L10.56 8.528L10.592 8.576L11.616 8.672L12.064 8.704H13.152L15.168 8.848L15.696 9.2L16 9.616L15.952 9.952L15.136 10.352L14.048 10.096L11.488 9.488L10.624 9.28H10.496V9.344L11.232 10.064L12.56 11.264L14.24 12.816L14.32 13.2L14.112 13.52L13.888 13.488L12.416 12.368L11.84 11.872L10.56 10.8H10.48V10.912L10.768 11.344L12.336 13.696L12.416 14.416L12.304 14.64L11.888 14.784L11.456 14.704L10.528 13.424L9.584 11.968L8.816 10.672L8.736 10.736L8.272 15.568L8.064 15.808L7.584 16L7.184 15.696L6.96 15.2Z"
            fill="currentColor"
          />
        </svg>
      )
    }
    if (provider !== 'codex') {
      return <span className="native-agent-provider-icon-glyph" />
    }
    return (
      <svg viewBox="0 0 16 16" className="native-agent-provider-icon-svg">
        <path
          d="M6.13671 5.82399V4.30398C6.13671 4.17596 6.18431 4.07991 6.29527 4.01598L9.32406 2.256C9.73637 2.01602 10.228 1.90406 10.7353 1.90406C12.6382 1.90406 13.8434 3.3921 13.8434 4.97604C13.8434 5.088 13.8434 5.21602 13.8274 5.34404L10.6877 3.488C10.4975 3.37605 10.3071 3.37605 10.1168 3.488L6.13671 5.82399ZM13.209 11.7441V8.11195C13.209 7.88789 13.1138 7.72791 12.9236 7.61594L8.94344 5.27995L10.2437 4.5279C10.3547 4.46397 10.4499 4.46397 10.5609 4.5279L13.5896 6.28789C14.4619 6.79996 15.0484 7.88789 15.0484 8.94385C15.0484 10.1598 14.335 11.28 13.209 11.7441ZM5.20114 8.54404L3.90086 7.77608C3.78989 7.71215 3.7423 7.6161 3.7423 7.48808V3.96811C3.7423 2.25615 5.04259 0.960061 6.80278 0.960061C7.46883 0.960061 8.08714 1.18413 8.61056 1.58409L5.48672 3.40816C5.29649 3.52012 5.20129 3.68011 5.20129 3.90418L5.20114 8.54404ZM7.99999 10.176L6.13671 9.12005V6.8801L7.99999 5.82414L9.8631 6.8801V9.12005L7.99999 10.176ZM9.19719 15.0401C8.53113 15.0401 7.91282 14.816 7.3894 14.4161L10.5132 12.5919C10.7034 12.48 10.7987 12.3201 10.7987 12.096V7.45596L12.1149 8.22392C12.2258 8.28785 12.2734 8.3839 12.2734 8.51192V12.0319C12.2734 13.7438 10.9572 15.0401 9.19719 15.0401ZM5.43898 11.4721L2.41018 9.71211C1.53796 9.20003 0.95134 8.11211 0.95134 7.05615C0.95134 5.82414 1.68077 4.72016 2.80657 4.25611V7.9041C2.80657 8.12817 2.90177 8.28815 3.092 8.40012L7.05637 10.72L5.75609 11.4721C5.64513 11.5361 5.54993 11.5361 5.43898 11.4721ZM5.26465 14.0961C3.47278 14.0961 2.15658 12.736 2.15658 11.056C2.15658 10.928 2.17249 10.8 2.18826 10.672L5.3121 12.4961C5.50234 12.608 5.69273 12.608 5.88297 12.4961L9.8631 10.1762V11.6962C9.8631 11.8242 9.8155 11.9202 9.70454 11.9841L6.67574 13.7441C6.26344 13.9841 5.77199 14.0961 5.26465 14.0961ZM9.19719 16C11.1159 16 12.7174 14.624 13.0823 12.8C14.8582 12.3359 16 10.6559 16 8.944C16 7.82396 15.5243 6.73603 14.668 5.95201C14.7473 5.61598 14.7949 5.27995 14.7949 4.94407C14.7949 2.65612 12.9554 0.944002 10.8305 0.944002C10.4025 0.944002 9.99013 1.00794 9.57782 1.15201C8.86416 0.447988 7.88099 0 6.80278 0C4.88403 0 3.28254 1.37593 2.91768 3.19999C1.14173 3.66404 0 5.34404 0 7.056C0 8.17604 0.475669 9.26397 1.33197 10.048C1.25269 10.384 1.20509 10.72 1.20509 11.0559C1.20509 13.3438 3.04456 15.0559 5.16946 15.0559C5.59753 15.0559 6.00984 14.9921 6.42215 14.848C7.13565 15.552 8.11882 16 9.19719 16Z"
          fill="currentColor"
        />
      </svg>
    )
  }

  protected async submitDraft(): Promise<void> {
    const text = this.state.draft.trim()
    if (
      !text ||
      !this.props.session ||
      this.state.sending ||
      this.props.session.status === 'running' ||
      this.props.session.readOnly ||
      this.state.signingIn
    ) {
      return
    }
    this.setState({ draft: '', sending: true })
    try {
      await this.props.onSend(text)
    } catch (error) {
      this.props.onError(error)
    } finally {
      this.setState({ sending: false })
    }
  }
}

@injectable()
export class NativeAgentChatWidget extends ReactWidget {
  static readonly ID = 'native-agent-chat-widget'

  @inject(NativeAgentService)
  protected readonly nativeAgentService: NativeAgentService

  @inject(AppStateService)
  protected readonly appStateService: AppStateService

  @inject(MessageService)
  protected readonly messageService: MessageService

  @inject(ClipboardService)
  protected readonly clipboardService: ClipboardService

  @inject(QuickInputService) @optional()
  protected readonly quickInputService: QuickInputService | undefined

  @inject(OpenerService)
  protected readonly openerService: OpenerService

  @inject(WidgetManager)
  protected readonly widgetManager: WidgetManager

  @inject(FileService)
  protected readonly fileService: FileService

  @inject(WorkspaceService)
  protected readonly workspaceService: WorkspaceService

  @inject(ApplicationShell)
  protected readonly shell: ApplicationShell

  @inject(WebSocketConnectionSource)
  protected readonly connectionSource: WebSocketConnectionSource

  protected session: NativeAgentSession | undefined
  protected startupMessage: string | undefined
  protected startupError = false
  protected readonly modelOptionsLoadedFor = new Set<string>()
  protected provider: NativeAgentProvider = 'codex'
  protected cwd = ''
  protected mcpServer: NativeAgentMcpServer | undefined
  protected initialized = false
  protected readonly openingEntities = new Set<string>()
  protected readonly editorFocusOrder: string[] = []
  protected readonly promptedDataverseUploadKeys = new Set<string>()
  protected dataverseReplacementPrompt: Promise<void> | undefined
  protected backendCloseRequested = false
  protected promptHistory: string[] = []
  protected optimisticMessages: OptimisticUserMessage[] = []
  protected sessionRefreshTimer: number | undefined
  protected sessionRefreshUntil = 0
  /**
   * Identity of the widget's current send attempt. A real Stop
   * acknowledgment for that attempt may release the composer before the
   * backend send settles (a stop during a slow setup keeps the send pending
   * until the setup answers); the identity keeps a stale stop
   * acknowledgment from releasing a newer attempt's composer.
   */
  protected sendAttemptId = 0
  /** Stop release for the in-flight send attempt, when there is one. */
  protected sendAttemptStop: { attempt: number; resolve: () => void } | undefined
  protected readonly deleteChatSessionButton: QuickInputButton = {
    iconClass: 'codicon-trashcan',
    tooltip: nls.localize('rockit/agentChat/deleteChat', 'Delete chat'),
    alwaysVisible: true,
  }

  initWidget(): void {
    if (this.initialized) {
      return
    }
    this.initialized = true
    this.id = NativeAgentChatWidget.ID
    this.title.label = nls.localize('rockit/agentChat/assistantTitle', 'AI Assistant')
    this.title.caption = nls.localize('rockit/agentChat/assistantTitle', 'AI Assistant')
    this.title.closable = true
    this.addClass('native-agent-chat')
    this.toDispose.push(
      this.nativeAgentService.onDidChangeSession((event) => {
        if (event.sessionId === this.session?.id) {
          this.session = event.session
          this.optimisticMessages = unmatchedOptimisticUserMessages(
            event.session,
            this.optimisticMessages,
          )
          this.updateTitle()
          this.update()
          if (event.session.status === 'running') {
            this.keepRefreshingRunningSession()
          }
          void this.maybePromptForDataverseCrateReplacement()
        }
      }),
    )
    this.toDispose.push(
      this.appStateService.onDidChangeSelector(
        (state) => state.nativeAgentActivityExpanded,
      )(() => this.update()),
    )
    this.toDispose.push(
      this.appStateService.onDidChangeSelector(
        (state) => state.roCrate,
      )(() => this.update()),
    )
    this.toDispose.push(
      this.shell.onDidChangeCurrentWidget(({ newValue }) => {
        if (newValue && this.isRoCrateEditorWidget(newValue)) {
          this.markEditorFocused(newValue.id)
        }
      }),
    )
    this.toDispose.push(
      this.connectionSource.onSocketDidOpen(() => {
        this.scheduleSessionRefresh(250)
      }),
    )
    void this.appStateService.ready.then(() => this.update())
    this.update()
  }

  async initialize(options: NativeAgentChatWidgetOptions): Promise<void> {
    this.id =
      options.instanceId ??
      `${NativeAgentChatWidget.ID}:${Math.random().toString(36).slice(2)}`
    this.provider = options.provider
    this.cwd = options.cwd
    this.mcpServer = options.mcpServer
    this.startupMessage = nls.localize(
      'rockit/agentChat/preparingMcp',
      'Preparing the agent and RO-Crate MCP connection…',
    )
    this.startupError = false
    this.updateTitle()
    this.update()
    if (options.deferSession) {
      return
    }
    // A widget without an MCP server is an offline history widget: every
    // session it starts is history-only (read-only, no adapter), so it can
    // never produce a send-capable chat missing the RO-Crate proxy — the
    // normal launcher open is what prepares MCP for send-capable chats.
    const session = await this.nativeAgentService.startSession({
      ...options,
      historyOnly: options.mcpServer === undefined,
    })
    if (this.isDisposed) {
      // The widget went away while the start was pending: dispose already
      // closed whatever session this widget held, and the late-returned
      // session (with its backend record and writer slot) must not survive
      // behind a gone widget.
      await this.closeLiveSession(session.id)
      return
    }
    this.session = session
    this.startupMessage = undefined
    void this.loadModelOptions(session.id)
    await this.refreshPromptHistory()
    this.updateTitle()
    this.update()
    void this.maybePromptForDataverseCrateReplacement()
  }

  showStartupError(message: string): void {
    this.startupMessage = message
    this.startupError = true
    this.update()
  }

  override dispose(): void {
    if (!this.isDisposed) {
      void this.closeBackendSession()
    }
    this.clearRecoveryTimers()
    super.dispose()
  }

  protected clearRecoveryTimers(): void {
    if (this.sessionRefreshTimer !== undefined) {
      window.clearTimeout(this.sessionRefreshTimer)
      this.sessionRefreshTimer = undefined
    }
  }

  protected async closeBackendSession(): Promise<void> {
    if (this.backendCloseRequested || !this.session?.id) {
      return
    }
    this.backendCloseRequested = true
    try {
      await this.nativeAgentService.closeSession(this.session.id)
    } catch (error) {
      console.warn('Failed to close native agent session:', error)
    }
  }

  protected updateTitle(): void {
    const label = nls.localize(
      'rockit/agentChat/providerChat',
      '{0} Chat',
      NATIVE_AGENT_PROVIDER_LABELS[this.provider],
    )
    this.title.label = label
    this.title.caption = `${label} - ${this.cwd}`
    this.title.iconClass = `native-agent-tab-icon provider-${this.provider}`
  }

  protected render(): React.ReactNode {
    return (
      <NativeAgentChatView
        provider={this.provider}
        cwd={this.cwd}
        session={this.session}
        startupMessage={this.startupMessage}
        startupError={this.startupError}
        optimisticMessages={this.optimisticMessages}
        entityIds={this.getEntityIds()}
        activityExpanded={this.appStateService.nativeAgentActivityExpanded}
        onActivityExpandedChange={this.handleActivityExpandedChange}
        onSelectEntity={this.handleSelectEntity}
        onOpenLink={this.handleOpenLink}
        onCopyChat={this.handleCopyChat}
        onShowHistory={this.handleShowHistory}
        onSearchPromptHistory={this.handleSearchPromptHistory}
        onCancel={this.handleCancel}
        onRespondToPermission={this.handleRespondToPermission}
        onSignIn={this.handleSignIn}
        onSetModel={this.handleSetModel}
        onSetEffort={this.handleSetEffort}
        modelOptionsLoading={!!this.session && !this.session.readOnly && !this.session.model &&
          !this.modelOptionsLoadedFor.has(this.session.id)}
        onSend={this.handleSend}
        onError={this.handleError}
        promptHistory={this.promptHistory}
      />
    )
  }

  protected readonly handleActivityExpandedChange = (expanded: boolean): void => {
    this.appStateService.nativeAgentActivityExpanded = expanded
  }

  protected readonly handleSelectEntity = (entityId: string): void => {
    void this.openRoCrateEditorForEntity(entityId)
  }

  protected readonly handleOpenLink = (href: string): void => {
    void this.openExternalLink(href)
  }

  protected readonly handleCopyChat = (): void => {
    void this.copyFullChatTranscript()
  }

  protected readonly handleShowHistory = (): void => {
    void this.showChatHistory()
  }

  protected readonly handleSearchPromptHistory = async (): Promise<string | undefined> => {
    return this.showPromptHistorySearch()
  }

  protected async refreshPromptHistory(): Promise<void> {
    const entries = await this.nativeAgentService.listPromptHistory({
      cwd: this.cwd,
      provider: this.provider,
      limit: 200,
    })
    this.promptHistory = entries.map((entry) => entry.text)
  }

  protected async showPromptHistorySearch(): Promise<string | undefined> {
    if (!this.quickInputService) {
      return undefined
    }
    const entries = await this.nativeAgentService.listPromptHistory({
      cwd: this.cwd,
      provider: this.provider,
      limit: 200,
    })
    const picks = entries.map((entry): QuickPickItem & { text: string } => ({
      label: this.truncateForPick(entry.text, 80),
      description: new Date(entry.sentAt).toLocaleString(),
      detail: entry.text,
      text: entry.text,
    }))
    const selected = await this.quickInputService.showQuickPick(picks, {
      title: nls.localize(
        'rockit/agentChat/searchPromptHistory',
        'Search Prompt History',
      ),
      placeholder: nls.localize(
        'rockit/agentChat/searchPreviousPrompts',
        'Search previous prompts',
      ),
      matchOnDescription: true,
      matchOnDetail: true,
    })
    return selected?.text
  }

  protected async showChatHistory(): Promise<void> {
    if (!this.quickInputService) {
      return
    }
    const sessions = await this.nativeAgentService.listChatSessions({
      cwd: this.cwd,
      provider: this.provider,
    })
    const remainingSessions = new Map(sessions.map((entry) => [entry.id, entry]))
    const sessionPicks = sessions.map((entry): NativeChatHistoryPick => ({
      kind: 'session',
      label: entry.title,
      description: `${entry.provider} · ${new Date(entry.updatedAt).toLocaleString()}`,
      detail: entry.preview || nls.localize(
        'rockit/agentChat/messageCount',
        '{0} messages',
        entry.messageCount,
      ),
      buttons: [this.deleteChatSessionButton],
      session: entry,
    }))
    const picks: NativeChatHistoryPick[] = sessions.length
      ? [
          {
            kind: 'clear-all',
            label: nls.localize(
              'rockit/agentChat/clearAllHistory',
              'Clear all chat history',
            ),
            description: nls.localize(
              'rockit/agentChat/savedChatCount',
              '{0} saved chats',
              sessions.length,
            ),
            iconClasses: ['codicon', 'codicon-clear-all'],
            alwaysShow: true,
            sessions,
          },
          ...sessionPicks,
        ]
      : sessionPicks
    const selected = await this.quickInputService.showQuickPick(picks, {
      title: nls.localize('rockit/agentChat/chatHistory', 'Chat History'),
      placeholder: nls.localize(
        'rockit/agentChat/selectPreviousChat',
        'Select a previous chat to reopen',
      ),
      matchOnDescription: true,
      matchOnDetail: true,
      onDidTriggerItemButton: (context) => {
        if (context.button === this.deleteChatSessionButton) {
          const item = context.item as NativeChatHistoryPick
          if (item.kind === 'session') {
            void this.deleteChatHistoryItem(item.session, context.removeItem, remainingSessions)
          }
        }
      },
    })
    if (!selected) {
      return
    }
    if (selected.kind === 'clear-all') {
      await this.clearChatHistory(Array.from(remainingSessions.values()))
      return
    }
    await this.reopenChatSession(selected.session.id)
  }

  protected async deleteChatHistoryItem(
    session: NativeChatSessionIndex,
    removeItem: () => void,
    remainingSessions: Map<string, NativeChatSessionIndex>,
  ): Promise<void> {
    await this.nativeAgentService.deleteChatSession(session.id)
    remainingSessions.delete(session.id)
    removeItem()
    if (this.openStoredChatId() === session.id) {
      await this.startFreshChatSession()
    }
  }

  protected async clearChatHistory(sessions: NativeChatSessionIndex[]): Promise<void> {
    if (!sessions.length) {
      return
    }
    const accepted = await new ConfirmDialog({
      title: nls.localize('rockit/agentChat/clearHistoryTitle', 'Clear Chat History?'),
      msg: nls.localize(
        'rockit/agentChat/clearHistoryQuestion',
        'Delete {0} saved chats for this workspace?',
        sessions.length,
      ),
      ok: nls.localize('rockit/agentChat/clearAll', 'Clear All'),
      cancel: nls.localize('rockit/common/cancel', 'Cancel'),
    }).open()
    if (!accepted) {
      return
    }
    await this.nativeAgentService.clearChatSessions({
      cwd: this.cwd,
      provider: this.provider,
    })
    this.quickInputService?.hide()
    await this.startFreshChatSession()
  }

  /** The stored chat id of the open session (its own id for a new chat). */
  protected openStoredChatId(): string | undefined {
    return this.session ? this.session.storedChatId ?? this.session.id : undefined
  }

  /**
   * True when a backend completion — a send's returned session, a refresh
   * snapshot, a sign-in result — may still write through to this widget:
   * it must be alive and showing the completion's session. A completion
   * that settles after the widget was disposed (a history reopen still
   * pending, a refresh in flight) is dropped instead of updating a gone
   * widget or firing its side effects.
   */
  protected completionIsCurrent(sessionId: string | undefined): boolean {
    return widgetAcceptsSessionCompletion(this.session, sessionId, this.isDisposed)
  }

  /**
   * Closes a live backend session this widget is done with, so a chat
   * switch never leaves a second live record (and its agent process)
   * running behind the widget — each open owns exactly one live session.
   */
  protected async closeLiveSession(sessionId: string): Promise<void> {
    try {
      await this.nativeAgentService.closeSession(sessionId)
    } catch (error) {
      console.warn('Failed to close the previous native agent session:', error)
    }
  }

  protected async startFreshChatSession(): Promise<void> {
    try {
      const next = await this.nativeAgentService.startSession({
        provider: this.provider,
        cwd: this.cwd,
        mcpServer: this.mcpServer,
        historyOnly: this.mcpServer === undefined,
      })
      if (this.isDisposed) {
        // The widget went away while the fresh start was pending: the
        // late-returned session (with its backend record and writer slot)
        // must not survive behind a gone widget — dispose already closed
        // the chat this widget held.
        await this.closeLiveSession(next.id)
        return
      }
      this.session = next
      void this.loadModelOptions(next.id)
    } catch (error) {
      // A fresh chat needs the provider's entry point installed (the
      // backend's installed-only gate): when it is not — for example after
      // the stored history of a disappeared provider was cleared — the
      // widget settles on no session instead of silently failing, and the
      // error says what is missing.
      this.session = undefined
      this.messageService.error(
        localizeNativeAgentServiceMessage(
          error instanceof Error ? error.message : String(error),
        ),
      )
    }
    await this.refreshPromptHistory()
    this.updateTitle()
    this.update()
  }

  protected async reopenChatSession(sessionId: string): Promise<void> {
    if (this.openStoredChatId() === sessionId) {
      return
    }
    let next: NativeAgentSession | undefined
    try {
      next = await this.nativeAgentService.startSession({
        provider: this.provider,
        cwd: this.cwd,
        resumeSessionId: sessionId,
        mcpServer: this.mcpServer,
        historyOnly: this.mcpServer === undefined,
      })
    } catch (error) {
      // A stored chat that can no longer be opened (for example its file
      // went missing) keeps the currently open chat instead of leaving the
      // history picker stuck; the error stays actionable.
      this.messageService.error(
        localizeNativeAgentServiceMessage(
          error instanceof Error ? error.message : String(error),
        ),
      )
      return
    }
    if (this.isDisposed) {
      // The widget went away while the reopen was pending: dispose already
      // closed the chat this widget was moving away from, and the reopened
      // session must not survive — its backend record and reserved writer
      // slot included — behind a gone widget.
      await this.closeLiveSession(next.id)
      return
    }
    // Switch only on success, then close the live session this widget is
    // moving away from — every open owns exactly one live backend record.
    const previous = this.session
    this.session = next
    void this.loadModelOptions(next.id)
    if (previous) {
      await this.closeLiveSession(previous.id)
    }
    await this.refreshPromptHistory()
    this.updateTitle()
    this.update()
  }

  protected truncateForPick(text: string, maxLength: number): string {
    const normalized = text.replace(/\s+/g, ' ').trim()
    return normalized.length <= maxLength ? normalized : `${normalized.slice(0, maxLength - 1)}…`
  }

  protected async copyFullChatTranscript(): Promise<void> {
    const transcript = this.serializeChatTranscript()
    if (!transcript.trim()) {
      return
    }
    await this.clipboardService.writeText(transcript)
    this.messageService.info(
      nls.localize('rockit/agentChat/transcriptCopied', 'Chat transcript copied.'),
    )
  }

  protected serializeChatTranscript(): string {
    const session = this.session
    if (!session) {
      return ''
    }
    const lines: string[] = [
      '# Native Agent Chat Transcript',
      '',
      `Session: ${session.id}`,
      `Provider: ${session.provider}`,
      `Workspace: ${session.cwd}`,
      `Status: ${session.status}`,
      `Created: ${session.createdAt}`,
      `Updated: ${session.updatedAt}`,
    ]
    if (session.lastError) {
      lines.push(`Last error: ${session.lastError}`)
    }
    lines.push('')

    for (const message of visibleNativeAgentMessages(session, this.optimisticMessages)) {
      if (message.role === 'system') {
        continue
      }
      lines.push(`## ${message.role} (${message.createdAt})`)
      if (message.streaming) {
        lines.push('')
        lines.push('_streaming_')
      }
      if (message.text.trim()) {
        lines.push('')
        lines.push(message.text.trim())
      }
      if (message.details?.length) {
        lines.push('')
        lines.push('### Details')
        message.details.forEach((detail, index) => {
          lines.push('')
          lines.push(`#### ${index + 1}. ${detail.title}`)
          lines.push(this.formatTranscriptDetail(detail))
        })
      }
      lines.push('')
    }

    return `${lines.join('\n').trim()}\n`
  }

  protected formatTranscriptDetail(detail: NativeAgentMessageDetail): string {
    const text = detail.text ?? ''
    const language = detail.language?.trim() ?? ''
    const fence = this.transcriptFence(text)
    return `${fence}${language}\n${text}\n${fence}`
  }

  protected transcriptFence(text: string): string {
    let longest = 2
    for (const match of text.matchAll(/`+/g)) {
      longest = Math.max(longest, match[0].length)
    }
    return '`'.repeat(longest + 1)
  }

  protected async openExternalLink(href: string): Promise<void> {
    try {
      await open(this.openerService, new URI(href), { openExternalApp: true })
    } catch (error) {
      console.error('NativeAgentChatWidget: failed to open link', { href, error })
      this.messageService.error(error instanceof Error ? error.message : String(error))
    }
  }

  protected scheduleSessionRefresh(delay = 1000): void {
    if (!this.session?.id || this.isDisposed) {
      return
    }
    if (this.sessionRefreshTimer !== undefined) {
      window.clearTimeout(this.sessionRefreshTimer)
    }
    this.sessionRefreshTimer = window.setTimeout(() => {
      this.sessionRefreshTimer = undefined
      void this.refreshSessionFromBackend()
    }, delay)
  }

  protected keepRefreshingRunningSession(): void {
    this.sessionRefreshUntil = Date.now() + 10 * 60 * 1000
    this.scheduleSessionRefresh(1000)
  }

  protected async refreshSessionFromBackend(): Promise<void> {
    const sessionId = this.session?.id
    if (!sessionId || this.isDisposed) {
      return
    }
    try {
      const session = await this.nativeAgentService.getSession(sessionId)
      // A refresh that settles after the widget switched chats (or closed)
      // is ignored: it describes the old session — or arrives for a widget
      // that is gone — and the currently open chat keeps its own state. A
      // disposed widget is never updated and never runs the refresh's side
      // effects (the Dataverse replacement prompt).
      if (session && this.completionIsCurrent(sessionId)) {
        this.session = session
        this.updateTitle()
        this.update()
        void this.maybePromptForDataverseCrateReplacement()
      }
      if (
        this.completionIsCurrent(sessionId) &&
        this.session?.status === 'running' &&
        Date.now() < this.sessionRefreshUntil
      ) {
        this.scheduleSessionRefresh(1000)
      }
    } catch (error) {
      if (this.completionIsCurrent(sessionId) && Date.now() < this.sessionRefreshUntil) {
        this.scheduleSessionRefresh(1000)
      }
    }
  }

  protected maybePromptForDataverseCrateReplacement(): void {
    // A disposed widget never starts the prompt chain — not from a stale
    // refresh, not from a send settling after close: the ConfirmDialog
    // (and the file write it can trigger) belongs to a live chat only.
    if (this.isDisposed || this.dataverseReplacementPrompt) {
      return
    }
    const candidate = this.findDataverseUploadReplacementCandidate()
    if (!candidate || this.promptedDataverseUploadKeys.has(candidate.key)) {
      return
    }
    this.promptedDataverseUploadKeys.add(candidate.key)
    this.dataverseReplacementPrompt = this.promptForDataverseCrateReplacement(candidate)
      .catch((error) => {
        console.error('NativeAgentChatWidget: failed to handle Dataverse RO-Crate prompt', error)
        this.messageService.error(error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        this.dataverseReplacementPrompt = undefined
        queueMicrotask(() => this.maybePromptForDataverseCrateReplacement())
      })
  }

  protected async promptForDataverseCrateReplacement(
    candidate: DataverseUploadReplacementCandidate,
  ): Promise<void> {
    const pidLine = candidate.pid
      ? `\n\n${nls.localize('rockit/agentChat/datasetPid', 'Dataset PID')}: ${candidate.pid}`
      : ''
    const urlLine = candidate.dataverseUrl ? `\n${candidate.dataverseUrl}` : ''
    const accepted = await new ConfirmDialog({
      title: nls.localize(
        'rockit/agentChat/useDataverseTitle',
        'Use Dataverse-updated RO-Crate?',
      ),
      msg:
        nls.localize(
          'rockit/agentChat/useDataverseMessage',
          'Dataverse returned an updated RO-Crate with assigned dataset and file IDs.\n\nReplace the local ro-crate-metadata.json with the Dataverse-updated version?\n\nThis enables future editing and syncing against the Dataverse dataset.',
        ) +
        pidLine +
        urlLine,
      ok: nls.localize(
        'rockit/agentChat/useDataverseVersion',
        'Use Dataverse Version',
      ),
      cancel: nls.localize(
        'rockit/agentChat/keepLocalVersion',
        'Keep Local Version',
      ),
    }).open()
    if (!dataverseReplacementMayApply(accepted, this.isDisposed)) {
      // A cancellation stays a cancellation, and an acceptance that
      // resolved after the widget was disposed is dropped: the dialog is
      // application-level and outlives the chat that opened it, but the
      // metadata write and the app state change belong to a live chat
      // only.
      return
    }
    await this.replaceLocalRoCrateWithDataverseCrate(candidate)
  }

  protected async replaceLocalRoCrateWithDataverseCrate(
    candidate: DataverseUploadReplacementCandidate,
  ): Promise<void> {
    const metadataUri = candidate.cratePath
      ? FileUri.create(candidate.cratePath)
      : this.workspaceService.tryGetRoots()?.[0]?.resource.resolve('ro-crate-metadata.json')
    if (!metadataUri) {
      throw new Error(nls.localize(
        'rockit/agentChat/noWorkspaceForReplacement',
        'Cannot replace RO-Crate metadata because no workspace is open.',
      ))
    }
    const pendingContent = await this.fileService.read(FileUri.create(candidate.tempPath))
    const crate = JSON.parse(pendingContent.value)
    await writeUtf8TextFile(this.fileService, metadataUri, JSON.stringify(crate, null, 2))
    this.appStateService.roCrate = crate
    this.appStateService.setRoCrateSnapshot(crate)
    this.appStateService.dirty = false
    this.messageService.info(nls.localize(
      'rockit/agentChat/dataverseVersionApplied',
      'Local ro-crate-metadata.json replaced with Dataverse-updated metadata.',
    ))
    this.update()
  }

  protected findDataverseUploadReplacementCandidate():
    | DataverseUploadReplacementCandidate
    | undefined {
    const messages = this.session?.messages ?? []
    for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
      const message = messages[messageIndex]
      const details = message.details ?? []
      for (let detailIndex = details.length - 1; detailIndex >= 0; detailIndex -= 1) {
        const detail = details[detailIndex]
        const values = this.expandJsonLikeValues(detail.text)
        for (const value of values) {
          const candidate = this.extractDataverseUploadReplacementCandidate(
            value,
            `${message.id}:${detailIndex}`,
          )
          if (candidate) {
            return candidate
          }
        }
      }
    }
    return undefined
  }

  protected expandJsonLikeValues(value: unknown, depth = 0): unknown[] {
    if (depth > 8) {
      return []
    }
    const values: unknown[] = [value]
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        try {
          values.push(...this.expandJsonLikeValues(JSON.parse(trimmed), depth + 1))
        } catch {
          // Keep the original string; not every tool output is JSON.
        }
      }
      return values
    }
    if (Array.isArray(value)) {
      for (const entry of value) {
        values.push(...this.expandJsonLikeValues(entry, depth + 1))
      }
      return values
    }
    if (value && typeof value === 'object') {
      for (const entry of Object.values(value as Record<string, unknown>)) {
        values.push(...this.expandJsonLikeValues(entry, depth + 1))
      }
    }
    return values
  }

  protected extractDataverseUploadReplacementCandidate(
    value: unknown,
    keyPrefix: string,
  ): DataverseUploadReplacementCandidate | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return undefined
    }
    const record = value as Record<string, any>
    const pending = this.asPendingDataverseCrate(record.pendingDataverseCrate)
    if (!pending || !this.looksLikeDataverseUploadResult(record)) {
      return undefined
    }
    const dataverseUrl =
      typeof record.dataverseUrl === 'string'
        ? record.dataverseUrl
        : typeof record.datasetUrl === 'string'
          ? record.datasetUrl
          : typeof pending.dataverseUrl === 'string'
            ? pending.dataverseUrl
            : undefined
    const pid =
      typeof record.pid === 'string'
        ? record.pid
        : typeof pending.pid === 'string'
          ? pending.pid
          : undefined
    return {
      key: `${keyPrefix}:${pending.id}`,
      pendingId: pending.id,
      tempPath: pending.tempPath,
      cratePath: pending.cratePath,
      pid,
      dataverseUrl,
    }
  }

  protected looksLikeDataverseUploadResult(record: Record<string, any>): boolean {
    if (record.pendingDataverseCrate) {
      return true
    }
    const requestUrl = String(record.requestUrl ?? record.url ?? '')
    if (requestUrl.includes('/api/arp/uploadRoCrateZip') || requestUrl.includes('/api/arp/rocrate')) {
      return true
    }
    const toolName = String(record.toolName ?? record.name ?? record.tool ?? '')
    if (toolName.includes('upload_rocrate_to_dataverse')) {
      return true
    }
    return false
  }

  protected asPendingDataverseCrate(value: unknown):
    | {
        id: string
        tempPath: string
        cratePath?: string
        pid?: string
        dataverseUrl?: string
      }
    | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return undefined
    }
    const record = value as Record<string, unknown>
    if (typeof record.id !== 'string' || typeof record.tempPath !== 'string') {
      return undefined
    }
    return {
      id: record.id,
      tempPath: record.tempPath,
      cratePath: typeof record.cratePath === 'string' ? record.cratePath : undefined,
      pid: typeof record.pid === 'string' ? record.pid : undefined,
      dataverseUrl: typeof record.dataverseUrl === 'string' ? record.dataverseUrl : undefined,
    }
  }

  protected extractRootArpPid(crate: Record<string, any>): string | undefined {
    const root = this.findRootDataset(crate)
    return typeof root?.['@arpPid'] === 'string' ? root['@arpPid'] : undefined
  }

  protected extractRootTitle(crate: Record<string, any>): string | undefined {
    const root = this.findRootDataset(crate)
    return typeof root?.title === 'string'
      ? root.title
      : typeof root?.name === 'string'
        ? root.name
        : undefined
  }

  protected findRootDataset(crate: Record<string, any>): Record<string, any> | undefined {
    const graph = Array.isArray(crate['@graph']) ? crate['@graph'] : []
    return graph.find(
      (entity): entity is Record<string, any> =>
        entity && typeof entity === 'object' && String(entity['@id']) === './',
    )
  }

  protected async openRoCrateEditorForEntity(entityId: string): Promise<void> {
    if (!entityId || this.openingEntities.has(entityId)) {
      return
    }
    this.openingEntities.add(entityId)
    const prevSelected = this.appStateService.selectedEntityId
    if (prevSelected !== entityId) {
      this.appStateService.selectedEntityId = entityId
    }

    try {
      const existingWidgetId = this.findWidgetIdForEntity(entityId)
      if (existingWidgetId) {
        this.appStateService.registerEntityEditor(existingWidgetId, entityId)
        await this.shell.activateWidget(existingWidgetId)
        this.markEditorFocused(existingWidgetId)
        return
      }

      const preferredEditor = this.getPreferredRoCrateEditorWidget()
      if (preferredEditor) {
        this.appStateService.registerEntityEditor(preferredEditor.id, entityId)
        await this.shell.activateWidget(preferredEditor.id)
        this.markEditorFocused(preferredEditor.id)
        return
      }

      const instanceId = `${RoCrateEditorWidget.ID}:${Math.random().toString(36).slice(2)}`
      const widget = await this.widgetManager.getOrCreateWidget(RoCrateEditorWidget.ID, {
        instanceId,
        entityId,
      })
      await this.shell.addWidget(widget, { area: 'main' })
      this.appStateService.registerEntityEditor(widget.id, entityId)
      await this.shell.activateWidget(widget.id)
      this.markEditorFocused(widget.id)
    } catch (error) {
      console.error('NativeAgentChatWidget: failed to open entity', { entityId, error })
      this.messageService.error(error instanceof Error ? error.message : String(error))
    } finally {
      this.openingEntities.delete(entityId)
    }
  }

  protected findWidgetIdForEntity(entityId: string): string | undefined {
    const mapping = this.appStateService.EIRCEIA ?? {}
    const matchingIds = Object.entries(mapping)
      .filter(([, mappedEntityId]) => mappedEntityId === entityId)
      .map(([widgetId]) => widgetId)
      .filter((widgetId) => Boolean(this.shell.getWidgetById(widgetId)))

    for (let index = this.editorFocusOrder.length - 1; index >= 0; index -= 1) {
      const widgetId = this.editorFocusOrder[index]
      if (matchingIds.includes(widgetId)) {
        return widgetId
      }
    }

    return matchingIds[0]
  }

  protected isRoCrateEditorWidget(widget: Widget): boolean {
    return widget.id.startsWith(RoCrateEditorWidget.ID)
  }

  protected markEditorFocused(widgetId: string): void {
    const index = this.editorFocusOrder.indexOf(widgetId)
    if (index >= 0) {
      this.editorFocusOrder.splice(index, 1)
    }
    this.editorFocusOrder.push(widgetId)
  }

  protected getPreferredRoCrateEditorWidget(): Widget | undefined {
    for (let index = this.editorFocusOrder.length - 1; index >= 0; index -= 1) {
      const widgetId = this.editorFocusOrder[index]
      const widget = this.shell.getWidgetById(widgetId)
      if (widget && this.isRoCrateEditorWidget(widget)) {
        return widget
      }
      this.editorFocusOrder.splice(index, 1)
    }

    const active = this.shell.activeWidget ?? this.shell.currentWidget
    if (active && this.isRoCrateEditorWidget(active)) {
      return active
    }

    for (const widget of this.shell.getWidgets('main')) {
      if (this.isRoCrateEditorWidget(widget)) {
        return widget
      }
    }

    return undefined
  }

  protected getEntityIds(): string[] {
    const graph = this.appStateService.roCrate?.['@graph']
    if (!Array.isArray(graph)) {
      return []
    }
    return graph
      .map((entity) => entity?.['@id'])
      .filter((entityId): entityId is string => typeof entityId === 'string' && entityId.length > 0)
  }

  protected readonly handleCancel = (): void => {
    const sessionId = this.session?.id
    if (sessionId) {
      void this.releaseComposerOnRealStop(sessionId)
    }
  }

  /**
   * A real Stop releases the in-flight send attempt's composer wait, but
   * only when it is safe: the stop must be acknowledged (the peer answered
   * or no turn was on the wire, so the returned session is no longer
   * running) and it must still apply to the same send attempt it was
   * clicked for. A stop the peer never acknowledged keeps the send's
   * normal wait, exactly like before.
   */
  protected async releaseComposerOnRealStop(sessionId: string): Promise<void> {
    const attemptAtStop = this.sendAttemptStop?.attempt
    if (attemptAtStop === undefined) {
      // No send of ours is waiting: the stop only cancels the backend turn.
      await this.nativeAgentService.cancel(sessionId).catch(() => undefined)
      return
    }
    let stopped: NativeAgentSession | undefined
    try {
      stopped = await this.nativeAgentService.cancel(sessionId)
    } catch {
      // The stop itself failed; the send keeps its normal wait.
      return
    }
    if (
      stopped &&
      stopped.status !== 'running' &&
      this.sendAttemptStop?.attempt === attemptAtStop
    ) {
      this.sendAttemptStop.resolve()
    }
  }

  protected readonly handleRespondToPermission = (
    sessionId: string,
    requestId: string,
    optionId?: string,
  ): void => {
    // The session that owns the clicked card, captured when the card was
    // rendered — never whichever session is currently open in this widget.
    // A click on a card whose session was closed or switched away from is
    // rejected by the backend and dropped here instead of answering some
    // other session's pending request.
    void this.nativeAgentService
      .respondToPermission(sessionId, requestId, optionId)
      .catch((error) =>
        console.warn('NativeAgentChatWidget: dropped a stale permission answer', error),
      )
  }

  /** Runs the standard sign-in for the session that owns the sign-in card. */
  protected readonly handleSignIn = async (sessionId: string): Promise<void> => {
    const session = await this.nativeAgentService.authenticate(sessionId)
    // The sign-in ran for the session that owned the card (captured at
    // click); only its completion must not flip the widget back to a chat
    // the user already switched away from — or update a widget that is
    // gone.
    if (session && this.completionIsCurrent(sessionId)) {
      this.session = session
      if (session.status === 'ready' && !session.model) {
        void this.loadModelOptions(sessionId)
      }
    }
    if (!this.isDisposed) {
      this.update()
    }
  }

  protected async loadModelOptions(sessionId: string): Promise<void> {
    this.modelOptionsLoadedFor.delete(sessionId)
    if (this.completionIsCurrent(sessionId)) this.update()
    try {
      const session = await this.nativeAgentService.loadModelOptions(sessionId)
      if (this.completionIsCurrent(sessionId)) {
        this.session = session
      }
    } catch (error) {
      console.warn('Model options unavailable:', error)
      if (this.completionIsCurrent(sessionId)) {
        this.messageService.error(error instanceof Error ? error.message : String(error))
      }
    } finally {
      this.modelOptionsLoadedFor.add(sessionId)
      if (this.completionIsCurrent(sessionId)) this.update()
    }
  }

  protected readonly handleSetModel = async (sessionId: string, modelId: string): Promise<void> => {
    const session = await this.nativeAgentService.setModel(sessionId, modelId)
    if (this.completionIsCurrent(sessionId)) {
      this.session = session
      this.update()
    }
  }

  protected readonly handleSetEffort = async (sessionId: string, effortId: string): Promise<void> => {
    const session = await this.nativeAgentService.setEffort(sessionId, effortId)
    if (this.completionIsCurrent(sessionId)) {
      this.session = session
      this.update()
    }
  }

  protected readonly handleSend = async (text: string): Promise<void> => {
    if (!this.session) {
      return
    }
    const sessionId = this.session.id
    const attempt = ++this.sendAttemptId
    this.optimisticMessages.push({
      sessionId,
      message: {
        id: `optimistic-${sessionId}-${attempt}`,
        role: 'user',
        text,
        createdAt: new Date().toISOString(),
      },
      insertAt: this.session.messages.length,
      knownMessageIds: this.session.messages.map((message) => message.id),
    })
    this.update()
    // The composer's send wait races a real Stop for this attempt: the user
    // stopping a send that is still settling (for example a stop during a
    // slow setup, whose backend send stays pending until the setup answers)
    // must not keep the composer locked until that answer arrives.
    const stoppedByUser = new Promise<void>((resolve) => {
      this.sendAttemptStop = { attempt, resolve }
    })
    this.keepRefreshingRunningSession()
    const request = this.nativeAgentService.sendMessage({
      sessionId,
      text,
      context: {
        selectedEntityId: this.appStateService.selectedEntityId,
        validationErrors: this.appStateService.validationErrors,
      },
    })
    let settledForAnotherChat = false
    try {
      const session = await Promise.race([request, stoppedByUser])
      if (session && this.completionIsCurrent(sessionId)) {
        // A completion for a session this widget switched away from (or
        // that was closed) mid-send is ignored: its outcome already
        // reached that chat through the session event stream, and the
        // currently open chat must not be replaced by the stale snapshot.
        this.session = session
        this.optimisticMessages = unmatchedOptimisticUserMessages(
          session,
          this.optimisticMessages,
        )
      }
    } catch (error) {
      if (this.completionIsCurrent(sessionId)) {
        throw error
      }
      // The send failed for a chat this widget no longer shows: reported
      // there through the session events, never surfaced as an error of
      // the chat the user switched to.
      settledForAnotherChat = true
    } finally {
      if (this.sendAttemptStop?.attempt === attempt) {
        this.sendAttemptStop = undefined
      }
      // The send may have lost the race to the stop; its late settlement
      // (including a rejection) must never surface as an unhandled error —
      // the session event stream already reports it in the chat.
      request.then(() => undefined, () => undefined)
    }
    if (settledForAnotherChat || this.isDisposed) {
      // A send that settled for another chat — or for a widget that is
      // gone — has nothing left to refresh or prompt here.
      return
    }
    await this.refreshPromptHistory()
    this.update()
    this.scheduleSessionRefresh(750)
    void this.maybePromptForDataverseCrateReplacement()
  }

  protected readonly handleError = (error: unknown): void => {
    this.messageService.error(
      localizeNativeAgentServiceMessage(
        error instanceof Error ? error.message : String(error),
      ),
    )
  }
}
