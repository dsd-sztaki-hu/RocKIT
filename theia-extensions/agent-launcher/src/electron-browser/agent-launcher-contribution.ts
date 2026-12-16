// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import {
  Command,
  CommandContribution,
  CommandRegistry,
  MAIN_MENU_BAR,
  MenuContribution,
  MenuModelRegistry,
  SelectionService,
  URI,
  UriSelection,
} from '@theia/core'
import { ApplicationShell, CommonCommands, WidgetManager } from '@theia/core/lib/browser'
import {
  AbstractDialog,
  ConfirmDialog,
  DialogProps,
} from '@theia/core/lib/browser/dialogs'
import { StorageService } from '@theia/core/lib/browser/storage-service'
import { EnvVariablesServer } from '@theia/core/lib/common/env-variables'
import { FileUri } from '@theia/core/lib/common/file-uri'
import { nls } from '@theia/core/lib/common/nls'
import { isWindows } from '@theia/core/lib/common/os'
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify'
import { FileService } from '@theia/filesystem/lib/browser/file-service'
import { TerminalService } from '@theia/terminal/lib/browser/base/terminal-service'
import { TerminalWidget } from '@theia/terminal/lib/browser/base/terminal-widget'
import { MessageService } from '@theia/core/lib/common/message-service'
import { buildCodexTerminalArgs } from './codex-terminal-args'
import { WorkspaceService } from '@theia/workspace/lib/browser'
import {
  getRocrateMcpServerPathCandidates,
  resolveAppProjectPathFromLocation,
  resolveRocrateMcpSocketPath,
} from 'rockit-common/lib/common/rocrate-mcp-config'
import {
  AROMA_AGENT_INSTRUCTIONS_COPY_TO_WORKSPACE,
  AgentLauncherPreferences,
} from '../common/agent-launcher-preferences'
import {
  NATIVE_AGENT_PROVIDER_IDS,
  NATIVE_AGENT_PROVIDER_LABELS,
  NativeAgentProvider,
  NativeAgentProviderStatus,
  NativeAgentService,
} from '../common/native-agent-protocol'
import {
  isStoredChatScopeReachable,
  planNativeChatOpen,
} from './native-chat-entry'
import type {
  McpKeepSetting,
  OpenCodeMcpConfigFormat,
  ParsedMcpServer,
} from './mcp-config'
import {
  chooseMcpServerName,
  forgetMcpKeepSetting,
  getOpenCodeMcpConfigFormat,
  hasRememberedMcpSetting,
  mcpServerMatches,
  mcpServerUsesSocket,
  parseMcpServerEntries,
  rememberMcpKeepSetting,
} from './mcp-config'
import { NativeAgentChatWidget } from './native-agent-chat-widget'
import type { NativeAgentChatWidgetOptions } from './native-agent-chat-widget'

type AgentSpec = {
  id: string
  executables: string[]
  markerPaths?: string[]
}

type AgentConfigKind = 'toml' | 'json'
type AgentMcpConfigSpec = {
  agentId: string
  configPath: string
  kind: AgentConfigKind
}

type RocrateMcpLaunchConfig = {
  command: string
  args: string[]
  env: Record<string, string>
  socketPath?: string
}

type RocrateMcpRuntime = {
  command: string
  env: Record<string, string>
}

type AgentInstructionPort = {
  ensureAgentFiles(directoryUri: URI, agentId: string): Promise<void>
}

type RocrateMcpConflictDecision = 'keep' | 'overwrite' | 'alongside'

const MCP_KEEP_SETTINGS_STORAGE_KEY = 'rockit:agent-launcher:kept-mcp-settings'

type RocrateMcpConflictDialogProps = DialogProps & {
  summary: string
  socketLabel: string
  socketPath: string
  questionTitle: string
  question: string
  overwriteTitle: string
  alongsideTitle: string
  overwriteSnippet: string
  alongsideSnippet: string
  keepLabel: string
  alongsideLabel: string
  overwriteLabel: string
}

class RocrateMcpConflictDialog extends AbstractDialog<RocrateMcpConflictDecision> {
  protected decision: RocrateMcpConflictDecision = 'keep'

  constructor(props: RocrateMcpConflictDialogProps) {
    super(props)
    this.contentNode.classList.add('rocrate-mcp-conflict-content')
    this.appendText('p', 'rocrate-mcp-conflict-summary', props.summary)

    const socket = this.node.ownerDocument.createElement('div')
    socket.className = 'rocrate-mcp-conflict-socket'
    const socketLabel = this.node.ownerDocument.createElement('span')
    socketLabel.className = 'rocrate-mcp-conflict-label'
    socketLabel.textContent = props.socketLabel
    const socketValue = this.node.ownerDocument.createElement('code')
    socketValue.textContent = props.socketPath
    socket.append(socketLabel, socketValue)
    this.contentNode.appendChild(socket)

    const question = this.node.ownerDocument.createElement('div')
    question.className = 'rocrate-mcp-conflict-question'
    const questionTitle = this.node.ownerDocument.createElement('div')
    questionTitle.className = 'rocrate-mcp-conflict-question-title'
    questionTitle.textContent = props.questionTitle
    const questionText = this.node.ownerDocument.createElement('div')
    questionText.className = 'rocrate-mcp-conflict-question-text'
    questionText.textContent = props.question
    question.append(questionTitle, questionText)
    this.contentNode.appendChild(question)

    this.appendCodeSection(props.overwriteTitle, props.overwriteSnippet)
    this.appendCodeSection(props.alongsideTitle, props.alongsideSnippet)

    this.appendChoiceButton(props.overwriteLabel, 'overwrite', false)
    this.appendChoiceButton(props.alongsideLabel, 'alongside', false)
    this.appendChoiceButton(props.keepLabel, 'keep', true)
  }

  get value(): RocrateMcpConflictDecision {
    return this.decision
  }

  protected appendChoiceButton(
    text: string,
    decision: RocrateMcpConflictDecision,
    primary: boolean,
  ): void {
    const button = primary
      ? this.appendAcceptButton(text)
      : this.appendButton(text, false)
    button.addEventListener('click', () => {
      this.decision = decision
      void this.accept()
    })
  }

  protected appendText(
    tagName: 'p',
    className: string,
    text: string,
  ): void {
    const element = this.node.ownerDocument.createElement(tagName)
    element.className = className
    element.textContent = text
    this.contentNode.appendChild(element)
  }

  protected appendCodeSection(title: string, snippet: string): void {
    const section = this.node.ownerDocument.createElement('section')
    section.className = 'rocrate-mcp-conflict-code-section'
    const heading = this.node.ownerDocument.createElement('div')
    heading.className = 'rocrate-mcp-conflict-code-title'
    heading.textContent = title
    const code = this.node.ownerDocument.createElement('pre')
    code.className = 'rocrate-mcp-conflict-code'
    code.textContent = snippet
    section.append(heading, code)
    this.contentNode.appendChild(section)
  }
}

const AGENT_SPECS: AgentSpec[] = [
  {
    id: 'codex',
    executables: ['codex'],
    markerPaths: ['.codex'],
  },
  {
    id: 'claude',
    executables: ['claude'],
    markerPaths: ['.claude'],
  },
  {
    id: 'opencode',
    executables: ['opencode'],
  },
  {
    id: 'kilo',
    executables: ['kilo'],
    markerPaths: ['.kilo'],
  },
  { id: 'roo', executables: ['roo'], markerPaths: ['.roo'] },
  {
    id: 'gemini',
    executables: ['gemini', 'gemini-cli'],
    markerPaths: ['.gemini'],
  },
  {
    id: 'antigravity',
    executables: ['agy'],
  },
  {
    id: 'qwen',
    executables: ['qwen-code', 'qwen'],
    markerPaths: ['.qwen', '.gemini'],
  },
]

const sharedAvailableAgents = new Map<string, string>()
const AGENT_TERMINAL_ICON_CLASS = 'codicon codicon-hubot'
const INSIDE_ROCKIT_AGENT_CONTEXT_PROMPT = [
  'You are launched from inside RocKIT.',
  '',
  'The configured RO-Crate MCP server is called RO-Crate MCP and VibeARP. When the user says either call name, use the configured RO-Crate MCP tools (often shown as rocrate); do not search for another MCP server.',
  '',
  'Before doing RO-Crate work, call the RO-Crate MCP tool `set_agent_session_context` with:',
  '{"launchContext":"inside_rockit","editorAlreadyOpen":true}',
  '',
  'Because RocKIT is already open for this session, do not suggest opening AROMA after edits.',
].join('\n')

const RO_CRATE_AI_MENU_PATH = [...MAIN_MENU_BAR, '4z_ro_crate', '4_ai']

function arraysEqual(a: string[] | undefined, b: string[] | undefined): boolean {
  if (!a || !b || a.length !== b.length) {
    return false
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false
    }
  }
  return true
}

function recordsEqual(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined,
): boolean {
  if (!a || !b) {
    return false
  }
  const aEntries = Object.entries(a)
  const bEntries = Object.entries(b)
  if (aEntries.length !== bEntries.length) {
    return false
  }
  return aEntries.every(([key, value]) => b[key] === value)
}

function isMcpKeepSetting(value: unknown): value is McpKeepSetting {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.agentId === 'string' &&
    typeof candidate.configPath === 'string' &&
    (candidate.kind === 'toml' || candidate.kind === 'json') &&
    typeof candidate.serverName === 'string' &&
    typeof candidate.signature === 'string'
  )
}

function joinPlatformPath(base: string, ...segments: string[]): string {
  const separator = isWindows ? '\\' : '/'
  const normalizedBase = base.replace(/[\\/]+$/, '')
  const normalizedSegments = segments.map((segment) =>
    segment.replace(/^[\\/]+|[\\/]+$/g, ''),
  )
  return [normalizedBase, ...normalizedSegments].join(separator)
}

function basenamePlatformPath(value: string): string {
  return value.split(/[\\/]/).pop() ?? value
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isElectronRuntimePath(value: string | undefined): boolean {
  return !!value && (
    /(?:^|[\\/])electron(?:\.exe)?$/i.test(value) ||
    /[\\/]electron[\\/]dist[\\/]electron(?:\.exe)?$/i.test(value)
  )
}

function toTomlBasicString(value: string): string {
  return `"${value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\u0008/g, '\\b')
    .replace(/\t/g, '\\t')
    .replace(/\n/g, '\\n')
    .replace(/\f/g, '\\f')
    .replace(/\r/g, '\\r')}"`
}

function toTomlInlineTable(values: Record<string, string>): string {
  return `{ ${Object.entries(values)
    .map(([key, value]) => `${key} = ${toTomlBasicString(value)}`)
    .join(', ')} }`
}

function agentCommandId(agentId: string): string {
  return `openAgent.${agentId}`
}

function agentTerminalCommandId(agentId: string): string {
  return `openAgent.${agentId}.terminal`
}

function agentChatCommandId(agentId: string): string {
  return `openAgent.${agentId}.chat`
}

function supportsNativeChat(agentId: string): agentId is NativeAgentProvider {
  return (NATIVE_AGENT_PROVIDER_IDS as readonly string[]).includes(agentId)
}

function toSerializableLaunchConfig(launchConfig: RocrateMcpLaunchConfig): {
  command: string
  args: string[]
  env: Record<string, string>
} {
  return {
    command: launchConfig.command,
    args: launchConfig.args,
    env: launchConfig.env,
  }
}

@injectable()
export class AgentLauncherContribution implements MenuContribution, CommandContribution {
  static readonly REFRESH_ACP_PROVIDERS_COMMAND_ID = 'agentLauncher.refreshAcpProviders'

  @inject(SelectionService) protected readonly selectionService: SelectionService
  @inject(WorkspaceService) protected readonly workspaceService: WorkspaceService
  @inject(FileService) protected readonly fileService: FileService
  @inject(TerminalService) protected readonly terminalService: TerminalService
  @inject(EnvVariablesServer) protected readonly envVariablesServer: EnvVariablesServer
  @inject(StorageService) protected readonly storageService: StorageService
  @inject(WidgetManager) protected readonly widgetManager: WidgetManager
  @inject(ApplicationShell) protected readonly shell: ApplicationShell
  @inject(MessageService) protected readonly messageService: MessageService
  @inject(NativeAgentService)
  protected readonly nativeAgentService: NativeAgentService
  @inject(AgentLauncherPreferences)
  protected readonly preferences: AgentLauncherPreferences
  @inject('AgentInstructionService')
  protected readonly agentInstructionService: AgentInstructionPort

  protected homeDirPath: string | undefined
  /**
   * Embedded-chat availability per provider, resolved by the backend from the
   * locally installed ACP entry points and, for Codex and Claude, the
   * user-installed CLIs their adapters launch.
   */
  protected readonly acpAvailability = new Map<NativeAgentProvider, boolean>()
  /** Last provider statuses, kept for actionable unavailability messages. */
  protected acpStatuses: NativeAgentProviderStatus[] = []
  /**
   * Crate paths (cwd) with saved chat transcripts per provider, so a
   * provider whose entry point disappeared stays reachable through its
   * stored history: the transcripts are history RocKIT already owns, and
   * the chat entry opens them read-only instead of vanishing with the
   * installation. Loaded with availability and refreshed together.
   */
  protected readonly storedChatCwds = new Map<NativeAgentProvider, Set<string>>()
  /** Opening a chat during startup must wait for the first provider scan. */
  protected initialDetection: Promise<void> | undefined
  /** One startup task per widget: creation and restore paths can race. */
  protected readonly nativeChatStartup = new WeakMap<NativeAgentChatWidget, Promise<void>>()

  @postConstruct()
  protected init(): void {
    this.initialDetection = this.initializeAgentDetection()
    this.widgetManager.onDidCreateWidget(({ factoryId, widget }) => {
      if (factoryId !== NativeAgentChatWidget.ID) return
      const options = this.widgetManager.getDescription(widget)?.options as
        NativeAgentChatWidgetOptions | undefined
      if (!options?.deferSession || !options.provider || !options.cwd) return

      // ShellLayoutRestorer applies a widget's saved state immediately after
      // its factory promise resolves. Defer one task so the chat can recover
      // its stored-chat ID before starting the normal MCP preparation flow.
      setTimeout(() => {
        if (widget.isDisposed) return
        void this.startDeferredNativeChat(
          widget as NativeAgentChatWidget,
          options,
          FileUri.create(options.cwd),
        )
      }, 0)
    })
  }

  protected async initializeAgentDetection(): Promise<void> {
    await this.loadHomeDirPath()
    // Terminal executable discovery and saved-history indexing can run beside
    // ACP detection. A chat only needs to wait for its availability result.
    void this.detectAvailableAgents().catch((error) =>
      console.warn('[agent-launcher] failed to detect terminal agents', error))
    void this.loadStoredChatScopes()
    await this.loadAcpAvailability()
  }

  /** Loads provider availability from backend detection. */
  protected async loadAcpAvailability(): Promise<NativeAgentProviderStatus[]> {
    try {
      const statuses = await this.nativeAgentService.listAcpProviders()
      this.updateAcpAvailability(statuses)
      return statuses
    } catch (error) {
      console.warn('[agent-launcher] failed to load ACP provider availability', error)
      return []
    }
  }

  /** Re-runs backend detection; installing or removing an agent shows here. */
  protected async refreshAcpAvailability(): Promise<NativeAgentProviderStatus[]> {
    try {
      const statuses = await this.nativeAgentService.refreshAcpProviders()
      this.updateAcpAvailability(statuses)
      await this.loadStoredChatScopes()
      return statuses
    } catch (error) {
      console.warn('[agent-launcher] failed to refresh ACP provider availability', error)
      return []
    }
  }

  protected updateAcpAvailability(statuses: NativeAgentProviderStatus[]): void {
    this.acpStatuses = statuses
    this.acpAvailability.clear()
    for (const status of statuses) {
      this.acpAvailability.set(status.provider, status.available)
    }
  }

  /**
   * Loads which providers have saved chat transcripts in which crates, so
   * the launcher can keep a disappeared provider's history reachable
   * (read-only) even in a fresh window where nothing is installed.
   */
  protected async loadStoredChatScopes(): Promise<void> {
    try {
      const sessions = await this.nativeAgentService.listChatSessions()
      this.storedChatCwds.clear()
      for (const session of sessions) {
        let cwds = this.storedChatCwds.get(session.provider)
        if (!cwds) {
          cwds = new Set<string>()
          this.storedChatCwds.set(session.provider, cwds)
        }
        cwds.add(session.cwd)
      }
    } catch (error) {
      console.warn('[agent-launcher] failed to load stored chat scopes', error)
    }
  }

  registerCommands(commands: CommandRegistry): void {
    for (const spec of AGENT_SPECS) {
      const command: Command = {
        id: agentCommandId(spec.id),
        category: nls.localizeByDefault(CommonCommands.FILE_CATEGORY),
        label: this.editWithAgentLabel(spec.id),
      }
      commands.registerCommand(
        command,
        {
          execute: async (uri?: URI) => {
            const targetUri = this.resolveAgentTargetUri(uri)
            if (targetUri) {
              await this.openAgentForUri(targetUri, spec.id)
            }
          },
          isEnabled: () => this.canOpenAgent(spec.id),
          isVisible: () => this.canOpenAgent(spec.id),
        },
      )

      const terminalCommand: Command = {
        id: agentTerminalCommandId(spec.id),
        category: nls.localizeByDefault(CommonCommands.FILE_CATEGORY),
        label: nls.localize('rockit/agentLauncher/openInTerminal', 'Open in Terminal'),
      }
      commands.registerCommand(
        terminalCommand,
        {
          execute: async (uri?: URI) => {
            const targetUri = this.resolveAgentTargetUri(uri)
            if (targetUri) {
              await this.openAgentForUri(targetUri, spec.id)
            }
          },
          isEnabled: () => this.canOpenAgent(spec.id),
          isVisible: () => supportsNativeChat(spec.id) && this.canOpenAgent(spec.id),
        },
      )

      if (supportsNativeChat(spec.id) && spec.id !== 'gemini') {
        const nativeAgentId = spec.id
        this.registerNativeChatCommand(commands, nativeAgentId)
      }
    }
    // Chat-only providers without a terminal command of their own.
    for (const provider of NATIVE_AGENT_PROVIDER_IDS) {
      if (!AGENT_SPECS.some((spec) => spec.id === provider)) {
        this.registerNativeChatCommand(commands, provider)
      }
    }
    commands.registerCommand(
      {
        id: AgentLauncherContribution.REFRESH_ACP_PROVIDERS_COMMAND_ID,
        category: nls.localizeByDefault(CommonCommands.FILE_CATEGORY),
        label: nls.localize(
          'rockit/agentLauncher/refreshAgentAvailability',
          'Refresh AI Agent Availability',
        ),
      },
      {
        execute: async () => {
          const statuses = await this.refreshAcpAvailability()
          const available = statuses.filter((status) => status.available)
          this.messageService.info(
            nls.localize(
              'rockit/agentLauncher/agentAvailabilityRefreshed',
              'AI agent availability refreshed: {0} available.',
              available.length ? available.map((status) => status.label).join(', ') : 'none',
            ),
          )
        },
      },
    )
  }

  protected registerNativeChatCommand(commands: CommandRegistry, provider: NativeAgentProvider): void {
    const chatCommand: Command = {
      id: agentChatCommandId(provider),
      category: nls.localizeByDefault(CommonCommands.FILE_CATEGORY),
      label: nls.localize('rockit/agentLauncher/chatInRockit', 'Chat in RocKIT'),
    }
    commands.registerCommand(
      chatCommand,
      {
        execute: async (uri?: URI) => {
          const targetUri = this.resolveAgentTargetUri(uri)
          if (targetUri) {
            await this.openNativeChatForUri(targetUri, provider)
          }
        },
        // The explicit URI a command or menu item was invoked with reaches
        // visibility and enabling through the exact same target resolution
        // execution uses, so a stored chat in one crate of a multi-root
        // workspace stays reachable (visible, enabled) when the command
        // names that crate — the current selection never overrides the
        // explicit target for gating.
        isEnabled: (uri?: URI) => this.canOpenNativeChat(provider, uri),
        isVisible: (uri?: URI) => this.canOpenNativeChat(provider, uri),
      },
    )
  }

  registerMenus(menus: MenuModelRegistry): void {
    for (const [index, spec] of AGENT_SPECS.entries()) {
      // Google account chats use Antigravity ACP; Gemini CLI remains the
      // terminal entry under the same user-facing Gemini menu.
      if (spec.id === 'antigravity') {
        continue
      }
      const orderPrefix = `a${String(index).padStart(2, '0')}`
      if (supportsNativeChat(spec.id)) {
        const agentMenuPath = [
          ...RO_CRATE_AI_MENU_PATH,
          `edit_with_${spec.id}`,
        ]
        menus.registerSubmenu(agentMenuPath, this.editWithAgentLabel(spec.id), {
          sortString: orderPrefix,
        })
        menus.registerMenuAction(agentMenuPath, {
          commandId: agentChatCommandId(spec.id === 'gemini' ? 'antigravity' : spec.id),
          label: nls.localize('rockit/agentLauncher/inRockit', 'In RocKIT'),
          order: 'a',
        })
        menus.registerMenuAction(agentMenuPath, {
          commandId: agentTerminalCommandId(spec.id),
          label: nls.localize('rockit/agentLauncher/inTerminal', 'In terminal'),
          order: 'b',
        })
        continue
      }
      menus.registerMenuAction(RO_CRATE_AI_MENU_PATH, {
        commandId: agentCommandId(spec.id),
        label: this.editWithAgentLabel(spec.id),
        order: orderPrefix,
      })
    }
    // Chat-only providers: registered for embedded chat without a terminal
    // command of their own (DeepSeek Harness, ZCode, Pi Coding Agent).
    const chatOnlyProviders = NATIVE_AGENT_PROVIDER_IDS.filter(
      (provider) => !AGENT_SPECS.some((spec) => spec.id === provider),
    )
    for (const [offset, provider] of chatOnlyProviders.entries()) {
      const orderPrefix = `a${String(AGENT_SPECS.length + offset).padStart(2, '0')}`
      const agentMenuPath = [...RO_CRATE_AI_MENU_PATH, `edit_with_${provider}`]
      menus.registerSubmenu(agentMenuPath, this.editWithAgentLabel(provider), {
        sortString: orderPrefix,
      })
      menus.registerMenuAction(agentMenuPath, {
        commandId: agentChatCommandId(provider),
        label: nls.localize('rockit/agentLauncher/inRockit', 'In RocKIT'),
        order: 'a',
      })
    }
    menus.registerMenuAction(RO_CRATE_AI_MENU_PATH, {
      commandId: AgentLauncherContribution.REFRESH_ACP_PROVIDERS_COMMAND_ID,
      label: nls.localize(
        'rockit/agentLauncher/refreshAgentAvailability',
        'Refresh AI Agent Availability',
      ),
      order: 'z',
    })
  }

  protected editWithAgentLabel(agentId: string): string {
    const providerLabel = agentId === 'gemini'
      ? 'Gemini'
      : supportsNativeChat(agentId)
      ? NATIVE_AGENT_PROVIDER_LABELS[agentId]
      : undefined
    return nls.localize(
      'rockit/agentLauncher/editWithAgent',
      'Edit with {0}',
      providerLabel ?? this.formatAgentName(agentId),
    )
  }

  protected canOpenAgent(agentId: string): boolean {
    return (
      sharedAvailableAgents.has(agentId) &&
      this.workspaceService.tryGetRoots().length > 0
    )
  }

  protected canOpenNativeChat(agentId: NativeAgentProvider, explicitUri?: URI): boolean {
    if (this.workspaceService.tryGetRoots().length === 0) {
      return false
    }
    // Every provider's embedded chat requires the backend to have detected
    // its usable local ACP entry point and, for Codex and Claude, the
    // user's installed CLI. A provider whose entry point is gone stays
    // reachable through its saved chats for this crate: they open
    // read-only, so the stored history survives the installation instead
    // of the entry disappearing with it. New chats remain installed-only
    // (the backend gate).
    if (this.acpAvailability.get(agentId) === true) {
      return true
    }
    // The stored-chat scope uses the same target resolution execution uses
    // (the explicit URI when the command carries one, otherwise the
    // selection's workspace root), so gating and opening never disagree
    // about which crate's history is reachable.
    return isStoredChatScopeReachable(
      this.storedChatCwds,
      agentId,
      this.currentWorkspaceCwd(explicitUri),
    )
  }

  /**
   * Filesystem path of the chat target: the selected or explicit workspace root.
   */
  protected currentWorkspaceCwd(explicitUri?: URI): string | undefined {
    // Gating and execution resolve the same root: the workspace root of the
    // current selection (or the explicit URI the command was invoked with,
    // falling back to the first root). A multi-root workspace therefore
    // never gates one crate's stored history while opening another's.
    const target = this.resolveAgentTargetUri(explicitUri)
    return target ? FileUri.fsPath(target) : undefined
  }

  protected resolveAgentTargetUri(explicitUri?: URI): URI | undefined {
    const selectedUri =
      explicitUri instanceof URI
        ? explicitUri
        : UriSelection.getUri(this.selectionService.selection)
    if (selectedUri) {
      const rootUri = this.workspaceService.getWorkspaceRootUri(selectedUri)
      if (rootUri) {
        return rootUri
      }
    }
    return this.workspaceService.tryGetRoots()[0]?.resource
  }

  protected async openNativeChatForUri(
    uri: URI,
    agentId: NativeAgentProvider,
  ): Promise<void> {
    const directoryUri = await this.resolveDirectoryUri(uri)
    const cwd = FileUri.fsPath(directoryUri)
    // Show the tab immediately. Provider detection and MCP launch resolution
    // can take seconds on a cold start; the widget displays their progress
    // without accidentally starting a history-only session in that interval.
    const instanceId = `${NativeAgentChatWidget.ID}:${agentId}:${Date.now().toString(36)}`
    const widget = await this.widgetManager.getOrCreateWidget(NativeAgentChatWidget.ID, {
      instanceId,
      provider: agentId,
      cwd,
      deferSession: true,
    }) as NativeAgentChatWidget
    await this.shell.addWidget(widget, { area: 'right' })
    await this.shell.activateWidget(widget.id)
    await this.startDeferredNativeChat(widget, {
      instanceId,
      provider: agentId,
      cwd,
      deferSession: true,
    }, directoryUri)
  }

  protected startDeferredNativeChat(
    widget: NativeAgentChatWidget,
    options: NativeAgentChatWidgetOptions,
    directoryUri: URI,
  ): Promise<void> {
    const existing = this.nativeChatStartup.get(widget)
    if (existing) return existing
    const startup = this.prepareAndStartNativeChat(widget, options, directoryUri).catch((error) => {
      if (!widget.isDisposed) {
        widget.showStartupError(error instanceof Error ? error.message : String(error))
      }
    })
    this.nativeChatStartup.set(widget, startup)
    return startup
  }

  protected async prepareAndStartNativeChat(
    widget: NativeAgentChatWidget,
    options: NativeAgentChatWidgetOptions,
    directoryUri: URI,
  ): Promise<void> {
    const { provider, cwd } = options
    // The launcher can become clickable as soon as saved chat scopes load,
    // while ACP detection is still pending. Wait for a real availability
    // result before deciding whether this is a writable or history chat.
    await this.initialDetection
    if (widget.isDisposed) return

    const availability = this.acpAvailability.get(provider)
    const restoredSessionId = widget.getRestoredStoredChatId()
    const storedSessions = availability === true && !restoredSessionId
      ? []
      : await this.nativeAgentService.listChatSessions({ cwd, provider })
    if (widget.isDisposed) return

    // A widget restored from the saved layout reopens the same stored chat.
    // If that chat was deleted while RocKIT was closed, fall back to the
    // regular launcher policy instead of leaving the widget in STARTING.
    const restoredSession = restoredSessionId
      ? storedSessions.find((session) => session.id === restoredSessionId)
      : undefined
    const plan = restoredSession
      ? {
          kind: 'stored-history' as const,
          resumeSessionId: restoredSession.id,
          wantsMcpServer: availability === true,
          wantsAgentFiles: false,
        }
      : planNativeChatOpen(availability, storedSessions)
    if (plan.kind === 'unavailable') {
      const status = this.acpStatuses.find((entry) => entry.provider === provider)
      widget.showStartupError(status?.detail ??
        `${NATIVE_AGENT_PROVIDER_LABELS[provider]} is not available for embedded chat.`)
      return
    }

    let mcpServer: { name: string; command: string; args: string[]; env: Record<string, string> } | undefined
    if (plan.wantsMcpServer) {
      // Every send-capable embedded chat receives the RO-Crate MCP server
      // through ACP session setup.
      const mcpLaunch = await this.resolveRocrateMcpLaunchConfig()
      mcpServer = {
        name: 'rocrate',
        command: mcpLaunch.command,
        args: mcpLaunch.args,
        env: mcpLaunch.env,
      }
    }
    if (plan.wantsAgentFiles && this.shouldCopyAgentInstructions()) {
      await this.agentInstructionService.ensureAgentFiles(directoryUri, provider)
    }
    if (widget.isDisposed) return
    await widget.initialize({
      ...options,
      deferSession: false,
      mcpServer,
      resumeSessionId: plan.kind === 'stored-history' ? plan.resumeSessionId : undefined,
    })
  }

  protected async openAgentForUri(uri: URI, agentId: string): Promise<void> {
    const launchId = `${agentId}:${Date.now().toString(36)}`
    const started = Date.now()
    const log = (stage: string, details: object = {}) =>
      console.info('[agent-launcher] terminal.launch', {
        launchId, stage, elapsedMs: Date.now() - started, ...details,
      })
    // Report stalled backend/PTY calls without cancelling a potentially slow start.
    const step = async <T>(stage: string, action: () => Promise<T>): Promise<T> => {
      log(`${stage}.start`)
      const timer = setTimeout(() => {
        console.warn('[agent-launcher] terminal.launch.pending', {
          launchId, stage, elapsedMs: Date.now() - started,
        })
      }, 15000)
      try {
        const result = await action()
        log(`${stage}.complete`)
        return result
      } finally {
        clearTimeout(timer)
      }
    }
    try {
      await this.launchAgentTerminal(uri, agentId, log, step)
    } catch (error) {
      console.error('[agent-launcher] terminal.launch.failed', {
        launchId, elapsedMs: Date.now() - started, error,
      })
      throw error
    }
  }

  protected async launchAgentTerminal(
    uri: URI,
    agentId: string,
    log: (stage: string, details?: object) => void,
    step: <T>(stage: string, action: () => Promise<T>) => Promise<T>,
  ): Promise<void> {
    const directoryUri = await step('resolve-directory', () => this.resolveDirectoryUri(uri))
    const cwd = FileUri.fsPath(directoryUri)
    const agentName = this.formatAgentName(agentId)
    log('target', { cwd, executable: sharedAvailableAgents.get(agentId), isWindows })
    const terminal = await step('create-widget', () => this.terminalService.newTerminal({
      // Terminal creation expects a URI; a raw Windows path loses its drive.
      cwd: directoryUri.toString(),
      title: agentName,
      iconClass: AGENT_TERMINAL_ICON_CLASS,
    }))
    const listeners = [
      terminal.onDidOpen(() => log('terminal.open', { terminalId: terminal.terminalId })),
      terminal.onDidOpenFailure(() => log('terminal.open-failed')),
      terminal.onShellTypeChanged((shellType) => log('terminal.shell-type', { shellType })),
      terminal.onTerminalDidClose(() => log('terminal.closed', { exitStatus: terminal.exitStatus })),
    ]
    let receivedOutput = false
    listeners.push(terminal.onOutput((data) => {
      if (!receivedOutput && data.length) {
        receivedOutput = true
        log('terminal.first-output', { length: data.length })
      }
    }))
    terminal.disposed.connect(() => {
      log('terminal.disposed')
      listeners.forEach((listener) => listener.dispose())
    })
    this.terminalService.open(terminal, { mode: 'activate' })
    await step('start-shell', () => terminal.start())
    // start() already emits onDidOpen before resolving.
    void terminal.processInfo.then(
      (info) => log('terminal.process', { executable: info.executable }),
      (error) => log('terminal.process-info-failed', { error: String(error) }),
    )
    this.setAgentTerminalStatus(
      terminal,
      agentId,
      nls.localize('rockit/agentLauncher/preparing', 'Preparing...'),
    )

    const executable = sharedAvailableAgents.get(agentId)
    if (!executable) {
      this.setAgentTerminalStatus(
        terminal,
        agentId,
        nls.localize('rockit/agentLauncher/executableNotFound', 'Executable not found'),
      )
      return
    }

    this.setAgentTerminalStatus(
      terminal,
      agentId,
      nls.localize('rockit/agentLauncher/checkingMcp', 'Checking MCP...'),
    )
    const mcpReady = await step('configure-mcp', () => this.ensureAgentMcpConfigured(agentId, directoryUri))
    log('mcp.result', { ready: mcpReady })
    if (!mcpReady) {
      this.setAgentTerminalStatus(
        terminal,
        agentId,
        nls.localize(
          'rockit/agentLauncher/mcpSetupFailed',
          'MCP setup cancelled/failed',
        ),
      )
      return
    }

    if (this.shouldCopyAgentInstructions()) {
      this.setAgentTerminalStatus(
        terminal,
        agentId,
        nls.localize(
          'rockit/agentLauncher/updatingInstructions',
          'Updating instructions...',
        ),
      )
      await step('copy-instructions', () => this.agentInstructionService.ensureAgentFiles(directoryUri, agentId))
    } else {
      this.setAgentTerminalStatus(
        terminal,
        agentId,
        nls.localize(
          'rockit/agentLauncher/usingWorkflowDocs',
          'Using MCP workflow docs...',
        ),
      )
    }

    this.setAgentTerminalStatus(
      terminal,
      agentId,
      nls.localize('rockit/agentLauncher/startingAgent', 'Starting {0}...', executable),
    )
    const launchArgs = this.buildAgentLaunchArgs(agentId, executable)
    try {
      await step('send-command', () => terminal.executeCommand({ cwd, args: launchArgs }))
      log('command.sent', { executable, receivedOutput })
      this.setAgentTerminalStatus(
        terminal,
        agentId,
        nls.localize('rockit/agentLauncher/running', 'Running'),
      )
    } catch (error) {
      console.warn('[agent-launcher] terminal.command-fallback', { agentId, executable, error })
      log('command.fallback')
      terminal.sendText(`${this.buildAgentFallbackCommand(agentId, executable)}\n`)
      this.setAgentTerminalStatus(
        terminal,
        agentId,
        nls.localize('rockit/agentLauncher/running', 'Running'),
      )
    }
  }

  protected setAgentTerminalStatus(
    terminal: TerminalWidget,
    agentId: string,
    status: string,
  ): void {
    const name = this.formatAgentName(agentId)
    const label = `${name} - ${status}`
    terminal.title.label = label
    terminal.title.caption = label
    terminal.title.iconClass = AGENT_TERMINAL_ICON_CLASS
  }

  protected formatAgentName(agentId: string): string {
    return agentId.charAt(0).toUpperCase() + agentId.slice(1)
  }

  protected shouldCopyAgentInstructions(): boolean {
    return this.preferences[AROMA_AGENT_INSTRUCTIONS_COPY_TO_WORKSPACE] === true
  }

  protected buildAgentLaunchArgs(agentId: string, executable: string): string[] {
    const args = this.buildRawAgentLaunchArgs(agentId, executable)
    if (isWindows) {
      return args
    }
    return ['bash', '-lc', this.buildUnixAgentLifecycleCommand(args)]
  }

  protected buildRawAgentLaunchArgs(agentId: string, executable: string): string[] {
    if (agentId === 'codex') {
      return buildCodexTerminalArgs(executable)
    }
    if (agentId === 'claude') {
      return [executable, '--append-system-prompt', INSIDE_ROCKIT_AGENT_CONTEXT_PROMPT]
    }
    return [executable]
  }

  protected buildAgentFallbackCommand(agentId: string, executable: string): string {
    const args = this.buildRawAgentLaunchArgs(agentId, executable)
    if (isWindows) {
      return args.map((arg) => this.quoteForWindowsCommand(arg)).join(' ')
    }
    return `bash -lc ${this.quoteForBash(this.buildUnixAgentLifecycleCommand(args))}`
  }

  protected buildUnixAgentLifecycleCommand(args: string[]): string {
    const command = args.map((arg) => this.quoteForBash(arg)).join(' ')
    const cleanup =
      'cleanup() { if command -v pkill >/dev/null 2>&1; then pkill -TERM -P "$$" 2>/dev/null || true; fi; }'
    return [
      cleanup,
      'trap cleanup EXIT HUP INT TERM',
      command,
      'status=$?',
      'cleanup',
      'exit "$status"',
    ].join('; ')
  }

  protected quoteForBash(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`
  }

  protected quoteForWindowsCommand(value: string): string {
    return `"${value.replace(/"/g, '\\"')}"`
  }

  protected async resolveDirectoryUri(uri: URI): Promise<URI> {
    const stat = await this.fileService.resolve(uri)
    return stat.isDirectory ? uri : uri.parent
  }

  protected async ensureAgentMcpConfigured(
    agentId: string,
    directoryUri: URI,
  ): Promise<boolean> {
    const cwd = FileUri.fsPath(directoryUri)
    const spec = this.resolveAgentMcpConfig(agentId, directoryUri)
    if (!spec) return false

    let launchConfig: RocrateMcpLaunchConfig
    try {
      launchConfig = await this.resolveRocrateMcpLaunchConfig()
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      await new ConfirmDialog({
        title: nls.localize('rockit/agentLauncher/mcpErrorTitle', 'RocKIT MCP Error'),
        msg,
        ok: nls.localize('rockit/agentLauncher/close', 'Close'),
      }).open()
      return false
    }
    if (agentId === 'claude') {
      return this.ensureClaudeMcpConfigured(directoryUri, launchConfig, cwd, spec)
    }

    const openCodeMcpFormat =
      agentId === 'opencode' ? await this.readOpenCodeMcpConfigFormat(spec) : undefined

    if (await this.isRocrateMcpConfigured(spec, launchConfig)) return true

    const entries = await this.readMcpConfigEntries(spec)
    const sameSocketConflict = this.findSameSocketConflict(entries, launchConfig)
    let serverName = 'rocrate'
    if (sameSocketConflict) {
      if (await this.hasRememberedMcpKeep(spec, sameSocketConflict)) {
        return true
      }
      const alternateName = chooseMcpServerName(entries.map((entry) => entry.name))
      const decision = await this.promptMcpSocketConflict(
        agentId,
        spec,
        launchConfig,
        sameSocketConflict,
        alternateName,
        openCodeMcpFormat,
      )
      if (!decision) {
        return false
      }
      if (decision === 'keep') {
        await this.rememberMcpKeep(spec, sameSocketConflict)
        return true
      }
      await this.forgetMcpKeep(spec, sameSocketConflict)
      if (decision === 'alongside') {
        serverName = alternateName
      }
    } else {
      const snippet = this.buildRocrateMcpSnippet(
        spec,
        launchConfig,
        'rocrate',
        openCodeMcpFormat,
      )
      const accepted = await new ConfirmDialog({
        title: nls.localize(
          'rockit/agentLauncher/mcpNotConfiguredTitle',
          'RocKIT MCP Not Configured',
        ),
        msg: nls.localize(
          'rockit/agentLauncher/mcpNotConfiguredMessage',
          'RocKIT MCP has not yet been configured for {0}.\n\nConfig file: {1}\n\nAdd this configuration now?\n\n{2}',
          this.formatAgentName(agentId),
          spec.configPath,
          snippet,
        ),
        ok: nls.localize('rockit/agentLauncher/addConfiguration', 'Add Configuration'),
        cancel: nls.localize('rockit/common/cancel', 'Cancel'),
      }).open()

      if (!accepted) return false
    }

    try {
      await this.writeRocrateMcpConfig(spec, launchConfig, serverName)
      return true
    } catch {
      return false
    }
  }

  protected resolveAgentMcpConfig(
    agentId: string,
    directoryUri: URI,
  ): AgentMcpConfigSpec | undefined {
    const home = this.resolveHomeDir(directoryUri)
    if (!home) return undefined
    const s = isWindows ? '\\' : '/'
    const configs: Record<string, { path: string; kind: AgentConfigKind }> = {
      codex: { path: `${home}${s}.codex${s}config.toml`, kind: 'toml' },
      claude: { path: `${home}${s}.claude.json`, kind: 'json' },
      opencode: { path: `${home}${s}.config${s}opencode${s}opencode.json`, kind: 'json' },
      kilo: { path: `${home}${s}.kilo${s}config.json`, kind: 'json' },
      roo: { path: `${home}${s}.roo${s}config.json`, kind: 'json' },
      gemini: { path: `${home}${s}.gemini${s}settings.json`, kind: 'json' },
      antigravity: { path: `${home}${s}.gemini${s}config${s}mcp_config.json`, kind: 'json' },
      qwen: { path: `${home}${s}.qwen${s}settings.json`, kind: 'json' },
    }
    const cfg = configs[agentId]
    return cfg ? { agentId, configPath: cfg.path, kind: cfg.kind } : undefined
  }

  protected resolveHomeDir(directoryUri: URI): string | undefined {
    const candidates = this.getHomeDirs()
    if (candidates.length > 0) return candidates[0]
    const directoryPath = FileUri.fsPath(directoryUri)
    if (!isWindows) {
      const match = directoryPath.match(/^\/(Users|home)\/([^/]+)/)
      return match ? `/${match[1]}/${match[2]}` : undefined
    }
    const winMatch = directoryPath.match(/^[a-zA-Z]:\\Users\\[^\\]+/)
    return winMatch ? winMatch[0] : undefined
  }

  protected async isRocrateMcpConfigured(
    spec: AgentMcpConfigSpec,
    launchConfig: RocrateMcpLaunchConfig,
  ): Promise<boolean> {
    const configUri = FileUri.create(spec.configPath)
    if (!(await this.fileService.exists(configUri))) return false
    const content = await this.readTextFile(configUri)
    const entries = parseMcpServerEntries(content, spec.kind, spec.agentId)
    if (entries.length > 0) {
      return entries.some(
        (entry) =>
          mcpServerMatches(entry, launchConfig.command, launchConfig.args) &&
          (spec.kind !== 'toml' || recordsEqual(entry.env, launchConfig.env)),
      )
    }

    if (spec.kind === 'toml') {
      return (
        content.includes(`command = ${toTomlBasicString(launchConfig.command)}`) &&
        content.includes(
          `args = [${launchConfig.args.map((arg) => toTomlBasicString(arg)).join(', ')}]`,
        ) &&
        content.includes(`env = ${toTomlInlineTable(launchConfig.env)}`)
      )
    }
    try {
      const parsed = JSON.parse(content)
      if (spec.agentId === 'opencode') {
        const rocrate = parsed.mcp?.servers?.rocrate ?? parsed.mcp?.rocrate
        return (
          Array.isArray(rocrate?.command) &&
          arraysEqual(rocrate.command, [launchConfig.command, ...launchConfig.args])
        )
      }
      const rocrate = parsed.mcpServers?.rocrate
      return (
        rocrate?.command === launchConfig.command &&
        arraysEqual(rocrate?.args, launchConfig.args)
      )
    } catch {
      return false
    }
  }

  protected async readMcpConfigEntries(
    spec: AgentMcpConfigSpec,
  ): Promise<ParsedMcpServer[]> {
    const configUri = FileUri.create(spec.configPath)
    if (!(await this.fileService.exists(configUri))) {
      return []
    }
    try {
      return parseMcpServerEntries(
        await this.readTextFile(configUri),
        spec.kind,
        spec.agentId,
      )
    } catch {
      return []
    }
  }

  protected async readOpenCodeMcpConfigFormat(
    spec: AgentMcpConfigSpec,
  ): Promise<OpenCodeMcpConfigFormat> {
    const configUri = FileUri.create(spec.configPath)
    if (!(await this.fileService.exists(configUri))) {
      return 'v1'
    }
    return getOpenCodeMcpConfigFormat(await this.readTextFile(configUri))
  }

  protected findSameSocketConflict(
    entries: ParsedMcpServer[],
    launchConfig: RocrateMcpLaunchConfig,
  ): ParsedMcpServer | undefined {
    const socketPath = launchConfig.socketPath
    if (!socketPath) {
      return undefined
    }
    return entries.find(
      (entry) =>
        entry.name === 'rocrate' && mcpServerUsesSocket(entry, socketPath, isWindows),
    )
  }

  protected createMcpKeepSetting(
    spec: AgentMcpConfigSpec,
    server: ParsedMcpServer,
  ): McpKeepSetting {
    return {
      agentId: spec.agentId,
      configPath: server.configPath ?? spec.configPath,
      kind: spec.kind,
      serverName: server.name,
      signature: server.signature,
    }
  }

  protected async hasRememberedMcpKeep(
    spec: AgentMcpConfigSpec,
    server: ParsedMcpServer,
  ): Promise<boolean> {
    const setting = this.createMcpKeepSetting(spec, server)
    const storedSettings = await this.readRememberedMcpKeeps()
    return hasRememberedMcpSetting(storedSettings, setting)
  }

  protected async rememberMcpKeep(
    spec: AgentMcpConfigSpec,
    server: ParsedMcpServer,
  ): Promise<void> {
    const setting = this.createMcpKeepSetting(spec, server)
    const storedSettings = await this.readRememberedMcpKeeps()
    const nextSettings = rememberMcpKeepSetting(storedSettings, setting)
    try {
      await this.storageService.setData(MCP_KEEP_SETTINGS_STORAGE_KEY, nextSettings)
    } catch (error) {
      console.warn('[agent-launcher] failed to remember MCP keep decision', error)
    }
  }

  protected async forgetMcpKeep(
    spec: AgentMcpConfigSpec,
    server: ParsedMcpServer,
  ): Promise<void> {
    const setting = this.createMcpKeepSetting(spec, server)
    const storedSettings = await this.readRememberedMcpKeeps()
    const nextSettings = forgetMcpKeepSetting(storedSettings, setting)
    if (nextSettings.length === storedSettings.length) {
      return
    }
    try {
      await this.storageService.setData(MCP_KEEP_SETTINGS_STORAGE_KEY, nextSettings)
    } catch (error) {
      console.warn('[agent-launcher] failed to clear MCP keep decision', error)
    }
  }

  protected async readRememberedMcpKeeps(): Promise<McpKeepSetting[]> {
    try {
      const stored = await this.storageService.getData<unknown>(
        MCP_KEEP_SETTINGS_STORAGE_KEY,
      )
      return Array.isArray(stored) ? stored.filter(isMcpKeepSetting) : []
    } catch (error) {
      console.warn('[agent-launcher] failed to read MCP keep decisions', error)
      return []
    }
  }

  protected async promptMcpSocketConflict(
    agentId: string,
    spec: AgentMcpConfigSpec,
    launchConfig: RocrateMcpLaunchConfig,
    conflict: ParsedMcpServer,
    alternateName: string,
    openCodeMcpFormat?: OpenCodeMcpConfigFormat,
  ): Promise<RocrateMcpConflictDecision | undefined> {
    const rocrateSnippet = this.buildRocrateMcpSnippet(
      spec,
      launchConfig,
      'rocrate',
      openCodeMcpFormat,
    )
    const alternateSnippet = this.buildRocrateMcpSnippet(
      spec,
      launchConfig,
      alternateName,
      openCodeMcpFormat,
    )
    const decision = await new RocrateMcpConflictDialog({
      title: nls.localize(
        'rockit/agentLauncher/mcpSocketConflictTitle',
        'RocKIT MCP Conflict',
      ),
      maxWidth: 860,
      wordWrap: 'break-word',
      summary: nls.localize(
        'rockit/agentLauncher/mcpSocketConflictSummary',
        'An MCP server named "{0}" is already configured for {1}.',
        conflict.name,
        this.formatAgentName(agentId),
      ),
      socketLabel: nls.localize(
        'rockit/agentLauncher/mcpSocketConflictSocketLabel',
        'Shared socket',
      ),
      socketPath: launchConfig.socketPath ?? '',
      questionTitle: nls.localize(
        'rockit/agentLauncher/mcpSocketConflictQuestionTitle',
        'Choose how RocKIT should handle this configuration',
      ),
      question: nls.localize(
        'rockit/agentLauncher/mcpSocketConflictQuestion',
        'Keep the current server, replace it with RocKIT, or add RocKIT alongside it as "{0}"?',
        alternateName,
      ),
      overwriteTitle: nls.localize(
        'rockit/agentLauncher/mcpSocketConflictOverwriteTitle',
        'RocKIT configuration — replace "rocrate"',
      ),
      alongsideTitle: nls.localize(
        'rockit/agentLauncher/mcpSocketConflictAlongsideTitle',
        'RocKIT configuration — add as "{0}"',
        alternateName,
      ),
      overwriteSnippet: rocrateSnippet,
      alongsideSnippet: alternateSnippet,
      keepLabel: nls.localize(
        'rockit/agentLauncher/mcpSocketConflictKeep',
        'Keep Current',
      ),
      alongsideLabel: nls.localize(
        'rockit/agentLauncher/mcpSocketConflictAlongside',
        'Add as "{0}"',
        alternateName,
      ),
      overwriteLabel: nls.localize(
        'rockit/agentLauncher/mcpSocketConflictOverwrite',
        'Replace "rocrate"',
      ),
    }).open()
    return decision
  }

  protected buildRocrateMcpSnippet(
    spec: AgentMcpConfigSpec,
    launchConfig: RocrateMcpLaunchConfig,
    serverName = 'rocrate',
    openCodeMcpFormat: OpenCodeMcpConfigFormat = 'v1',
  ): string {
    if (spec.kind === 'toml') {
      return [
        `[mcp_servers.${serverName}]`,
        `command = ${toTomlBasicString(launchConfig.command)}`,
        `args = [${launchConfig.args.map((arg) => toTomlBasicString(arg)).join(', ')}]`,
        'startup_timeout_sec = 30',
        `env = ${toTomlInlineTable(launchConfig.env)}`,
      ].join('\n')
    }
    if (spec.agentId === 'opencode') {
      const server = {
        type: 'local',
        ...(openCodeMcpFormat === 'v2' ? { disabled: false } : { enabled: true }),
        command: [launchConfig.command, ...launchConfig.args],
        environment: launchConfig.env,
      }
      return JSON.stringify(
        openCodeMcpFormat === 'v2'
          ? { mcp: { servers: { [serverName]: server } } }
          : { mcp: { [serverName]: server } },
        null,
        2,
      )
    }
    return JSON.stringify(
      {
        mcpServers: {
          [serverName]: toSerializableLaunchConfig(launchConfig),
        },
      },
      null,
      2,
    )
  }

  protected async resolveRocrateServerPath(): Promise<string> {
    const processEnv = (globalThis as any).process?.env
    const configuredAppProjectPath =
      processEnv?.THEIA_APP_PROJECT_PATH ??
      (await this.envVariablesServer.getValue('THEIA_APP_PROJECT_PATH'))?.value
    const configuredServerPath =
      processEnv?.ROCKIT_ROCRATE_MCP_SERVER_PATH ??
      (await this.envVariablesServer.getValue('ROCKIT_ROCRATE_MCP_SERVER_PATH'))?.value
    const runtime = this.getElectronRuntimePaths()
    const locationPath =
      typeof window === 'undefined' ? undefined : window.location.pathname
    const processPlatform = this.getProcessPlatform(
      configuredAppProjectPath,
      configuredServerPath,
      runtime.resourcesPath,
      locationPath,
      this.homeDirPath,
    )
    const appProjectPath =
      this.normalizePlatformPath(configuredAppProjectPath, processPlatform) ??
      resolveAppProjectPathFromLocation(
        locationPath,
        processPlatform,
      )
    const unique = getRocrateMcpServerPathCandidates({
      platform: processPlatform,
      appProjectPath,
      resourcesPath: runtime.resourcesPath,
      serverPathOverride: this.normalizePlatformPath(configuredServerPath, processPlatform),
    })
    for (const candidate of unique) {
      if (await this.fileService.exists(FileUri.create(candidate))) return candidate
    }
    throw new Error(nls.localize(
      'rockit/agentLauncher/serverNotFound',
      'Server not found. Tried: {0}',
      unique.join(' | '),
    ))
  }

  protected async resolveRocrateMcpLaunchConfig(): Promise<RocrateMcpLaunchConfig> {
    const runtime = await this.runMcpResolutionStep(nls.localize(
      'rockit/agentLauncher/runtime',
      'runtime',
    ), () =>
      this.resolveRocrateMcpRuntime(),
    )
    const serverPath = await this.runMcpResolutionStep(nls.localize(
      'rockit/agentLauncher/serverPath',
      'server path',
    ), () =>
      this.resolveRocrateServerPath(),
    )
    const socketPath = await this.runMcpResolutionStep(nls.localize(
      'rockit/agentLauncher/socketPath',
      'socket path',
    ), () =>
      this.resolveRocrateMcpSocketPath(),
    )
    const selectedLocale =
      nls.localization?.languageId ?? nls.locale ?? nls.defaultLocale ?? 'en'
    return {
      command: runtime.command,
      args: [serverPath, '--connect', socketPath],
      env: {
        ...runtime.env,
        ROCRATE_MCP_DEFAULT_MODE: 'local',
        ROCRATE_DASHBOARD_LOCALE: selectedLocale.toLowerCase().startsWith('hu')
          ? 'hu'
          : 'en',
      },
      socketPath,
    }
  }

  protected async runMcpResolutionStep<T>(
    label: string,
    resolve: () => Promise<T>,
  ): Promise<T> {
    try {
      return await resolve()
    } catch (error) {
      console.error(`[agent-launcher] MCP ${label} resolution failed`, error)
      const detail =
        error instanceof Error ? error.stack ?? error.message : String(error)
      throw new Error(nls.localize(
        'rockit/agentLauncher/resolutionFailed',
        'MCP {0} resolution failed:\n{1}',
        label,
        detail,
      ))
    }
  }

  protected async resolveRocrateMcpRuntime(): Promise<RocrateMcpRuntime> {
    const processValue = (globalThis as any).process
    const processEnv = processValue?.env ?? {}
    const nodeOverride =
      processEnv.ROCKIT_ROCRATE_MCP_NODE_PATH ??
      (await this.envVariablesServer.getValue('ROCKIT_ROCRATE_MCP_NODE_PATH'))?.value
    const electronRunAsNodeOverride =
      processEnv.ROCKIT_ROCRATE_MCP_ELECTRON_RUN_AS_NODE ??
      (await this.envVariablesServer.getValue('ROCKIT_ROCRATE_MCP_ELECTRON_RUN_AS_NODE'))?.value

    const runtime = this.getElectronRuntimePaths()
    // The renderer's process.execPath can be unavailable under context isolation;
    // the backend always reports the live Electron binary via getExecPath().
    const execPath = runtime.execPath ?? (await this.envVariablesServer.getExecPath())

    // NOTE: this marker confirms whether the runtime-resolution code that uses
    // the app.asar-based packaged check is actually present in this build.
    console.info('[agent-launcher] MCP runtime resolution START (code=v2/app.asar)', {
      platform: processValue?.platform,
      arch: processValue?.arch,
      electronVersion: processValue?.versions?.electron,
      chromeVersion: processValue?.versions?.chrome,
      nodeVersion: processValue?.versions?.node,
      resourcesPath: runtime.resourcesPath,
      rendererExecPath: runtime.execPath,
      resolvedExecPath: execPath,
      nodeOverride,
      hasWindowLocation: typeof window !== 'undefined',
      windowLocationPathname: typeof window === 'undefined' ? undefined : window.location.pathname,
    })

    if (nodeOverride) {
      const env: Record<string, string> = {}
      if (
        electronRunAsNodeOverride === '1' ||
        isElectronRuntimePath(nodeOverride)
      ) {
        env.ELECTRON_RUN_AS_NODE = '1'
      }
      console.info('[agent-launcher] MCP runtime resolution => override-node', {
        command: nodeOverride,
        electronRunAsNode: env.ELECTRON_RUN_AS_NODE === '1',
      })
      return { command: nodeOverride, env }
    }

    let packaged = false
    if (execPath) {
      // process.resourcesPath is not always exposed to the renderer, so the
      // app.asar existence check is optional; the execPath heuristic below still
      // distinguishes packaged from dev when resourcesPath is unavailable.
      packaged = await this.isPackagedElectronRuntime(runtime.resourcesPath, execPath)
    }
    console.info('[agent-launcher] MCP runtime resolution packaged check', {
      resourcesPathPresent: !!runtime.resourcesPath,
      execPathPresent: !!execPath,
      packaged,
    })

    // Packaged build: launch the bundled Electron executable as a plain Node
    // runtime (ELECTRON_RUN_AS_NODE=1), independent of the user's Node install.
    if (packaged && execPath) {
      console.info('[agent-launcher] MCP runtime resolution => packaged-electron-as-node', { command: execPath })
      return {
        command: execPath,
        env: { ELECTRON_RUN_AS_NODE: '1' },
      }
    }

    // Development build: prefer the Node the user has installed on their system.
    const nodeCommand = await this.findExecutableAbsolutePath(['node'])
    if (nodeCommand) {
      console.info('[agent-launcher] MCP runtime resolution => user-node', { command: nodeCommand })
      return { command: nodeCommand, env: {} }
    }

    // Last-resort fallback when no user Node is on PATH: run the Electron binary
    // as Node so the server can still start.
    if (execPath) {
      const env: Record<string, string> = {}
      if (processValue?.versions?.electron) {
        env.ELECTRON_RUN_AS_NODE = '1'
      }
      console.info('[agent-launcher] MCP runtime resolution => fallback-electron-as-node', { command: execPath })
      return { command: execPath, env }
    }

    throw new Error(nls.localize(
      'rockit/agentLauncher/nodeRuntimeNotFound',
      'Could not resolve a Node runtime for the RO-Crate MCP server.',
    ))
  }

  /**
   * Detects a packaged (production) Electron build. Mirrors Electron's own
   * `app.isPackaged` check: a packaged app ships an `app.asar` archive inside
   * its Resources directory, whereas the development Electron binary (run from
   * `node_modules/electron`) only ships `default_app.asar`. This is reliable on
   * Windows, macOS and Linux alike because it depends neither on the frontend
   * URL nor on the user having Node installed.
   */
  protected async isPackagedElectronRuntime(
    resourcesPath: string | undefined,
    execPath: string,
  ): Promise<boolean> {
    let asarPath: string | undefined
    let asarExists = false
    let asarError: string | undefined
    if (resourcesPath) {
      asarPath = joinPlatformPath(resourcesPath, 'app.asar')
      try {
        asarExists = await this.fileService.exists(FileUri.create(asarPath))
      } catch (error) {
        asarError = error instanceof Error ? error.message : String(error)
      }
    }

    const heuristic = !(
      /[\\/]node_modules[\\/]/i.test(execPath) ||
      /[\\/]electron[\\/]dist[\\/]/i.test(execPath) ||
      /[\\/]default_app\.asar(?:[\\/]|$)/i.test(execPath)
    )
    const result = asarExists || heuristic

    console.info('[agent-launcher] isPackagedElectronRuntime', {
      resourcesPath,
      asarPath,
      asarExists,
      asarError,
      execPath,
      heuristic,
      result,
    })
    return result
  }

  protected async resolveRocrateMcpSocketPath(): Promise<string> {
    const env = (globalThis as any).process?.env
    const socketPathOverride =
      env?.ROCKIT_ROCRATE_MCP_SOCKET_PATH ??
      (await this.envVariablesServer.getValue('ROCKIT_ROCRATE_MCP_SOCKET_PATH'))?.value
    const username =
      env?.USERNAME ?? (await this.envVariablesServer.getValue('USERNAME'))?.value
    const homeDirs = this.getHomeDirs()
    const processPlatform = this.getProcessPlatform(
      socketPathOverride,
      ...homeDirs,
      this.homeDirPath,
    )
    return resolveRocrateMcpSocketPath({
      homeDir: homeDirs.length > 0 ? homeDirs[0] : this.homeDirPath,
      platform: processPlatform,
      socketPathOverride,
      username,
    })
  }

  protected async writeRocrateMcpConfig(
    spec: AgentMcpConfigSpec,
    launchConfig: RocrateMcpLaunchConfig,
    serverName = 'rocrate',
  ): Promise<void> {
    const configUri = FileUri.create(spec.configPath)
    await this.fileService.createFolder(configUri.parent)
    const exists = await this.fileService.exists(configUri)

    if (spec.kind === 'toml') {
      const snippet = this.buildRocrateMcpSnippet(spec, launchConfig, serverName)
      const content = exists ? await this.readTextFile(configUri) : ''
      const sectionPattern = new RegExp(
        `\\[mcp_servers\\.${escapeRegExp(serverName)}\\][\\s\\S]*?(?=\\n\\[|$)`,
      )
      const updated = sectionPattern.test(content)
        ? content.replace(sectionPattern, snippet)
        : `${content}\n${snippet}`
      await this.fileService.write(configUri, updated)
      return
    }

    const content = exists ? await this.readTextFile(configUri) : '{}'
    const json = JSON.parse(content)
    if (spec.agentId === 'opencode') {
      const existingMcp =
        json.mcp && typeof json.mcp === 'object' && !Array.isArray(json.mcp)
          ? json.mcp as Record<string, unknown>
          : {}
      const format = getOpenCodeMcpConfigFormat(content)
      const server = {
        type: 'local',
        ...(format === 'v2' ? { disabled: false } : { enabled: true }),
        command: [launchConfig.command, ...launchConfig.args],
        environment: launchConfig.env,
      }
      if (format === 'v2') {
        const existingServers =
          existingMcp.servers &&
          typeof existingMcp.servers === 'object' &&
          !Array.isArray(existingMcp.servers)
            ? existingMcp.servers as Record<string, unknown>
            : {}
        json.mcp = {
          ...existingMcp,
          servers: { ...existingServers, [serverName]: server },
        }
      } else {
        json.mcp = { ...existingMcp, [serverName]: server }
      }
    } else {
      json.mcpServers = {
        ...(json.mcpServers || {}),
        [serverName]: toSerializableLaunchConfig(launchConfig),
      }
    }
    await this.fileService.write(configUri, JSON.stringify(json, null, 2))
  }

  protected async ensureClaudeMcpConfigured(
    directoryUri: URI,
    launchConfig: RocrateMcpLaunchConfig,
    cwd: string,
    spec: AgentMcpConfigSpec,
  ): Promise<boolean> {
    const home = this.resolveHomeDir(directoryUri)
    if (!home) {
      return false
    }
    const entries = await this.readClaudeMcpConfigEntries(home)
    if (entries.some((entry) =>
      mcpServerMatches(entry, launchConfig.command, launchConfig.args),
    )) {
      return true
    }

    let serverName = 'rocrate'
    const sameSocketConflict = this.findSameSocketConflict(entries, launchConfig)
    if (sameSocketConflict) {
      if (await this.hasRememberedMcpKeep(spec, sameSocketConflict)) {
        return true
      }
      const alternateName = chooseMcpServerName(entries.map((entry) => entry.name))
      const decision = await this.promptMcpSocketConflict(
        'claude',
        spec,
        launchConfig,
        sameSocketConflict,
        alternateName,
      )
      if (!decision) {
        return false
      }
      if (decision === 'keep') {
        await this.rememberMcpKeep(spec, sameSocketConflict)
        return true
      }
      await this.forgetMcpKeep(spec, sameSocketConflict)
      if (decision === 'alongside') {
        serverName = alternateName
      }
    }

    const claudeExecutable =
      (await this.findExecutableAbsolutePath(['claude'])) ?? 'claude'
    const payload = this.buildClaudeAddMcpPayload(launchConfig)
    const accepted = await new ConfirmDialog({
      title: nls.localize(
        'rockit/agentLauncher/mcpNotConfiguredTitle',
        'RocKIT MCP Not Configured',
      ),
      msg: [
        nls.localize(
          'rockit/agentLauncher/mcpNotConfiguredFor',
          'RocKIT MCP has not yet been configured for {0}.',
          'Claude',
        ),
        '',
        nls.localize('rockit/agentLauncher/rockitWillRun', 'RocKIT will run:'),
        `claude mcp add-json --scope user ${serverName} <payload>`,
        '',
        `claude: ${claudeExecutable}`,
        `node: ${launchConfig.command}`,
        `server: ${launchConfig.args.join(' ')}`,
        '',
        nls.localize(
          'rockit/agentLauncher/addConfigurationQuestion',
          'Add this configuration now?',
        ),
      ].join('\n'),
      ok: nls.localize('rockit/agentLauncher/addConfiguration', 'Add Configuration'),
      cancel: nls.localize('rockit/common/cancel', 'Cancel'),
    }).open()
    if (!accepted) {
      return false
    }
    try {
      if (!isWindows && serverName === 'rocrate') {
        await this.executeCommandArgs(
          cwd,
          [claudeExecutable, 'mcp', 'remove', '--scope', 'user', 'rocrate'],
          'claude.mcp.remove',
          true,
        )
      }
      await this.executeCommandArgs(
        cwd,
        [claudeExecutable, 'mcp', 'add-json', '--scope', 'user', serverName, payload],
        'claude.mcp.add',
      )
      return this.waitForClaudeMcpConfigured(home, launchConfig)
    } catch {
      return false
    }
  }

  protected buildClaudeAddMcpPayload(launchConfig: RocrateMcpLaunchConfig): string {
    return JSON.stringify({
      type: 'stdio',
      command: launchConfig.command,
      args: launchConfig.args,
      env: launchConfig.env,
    })
  }

  protected async isClaudeMcpConfigured(
    homeDir: string,
    launchConfig: RocrateMcpLaunchConfig,
  ): Promise<boolean> {
    const entries = await this.readClaudeMcpConfigEntries(homeDir)
    return entries.some((entry) =>
      mcpServerMatches(entry, launchConfig.command, launchConfig.args),
    )
  }

  protected async readClaudeMcpConfigEntries(
    homeDir: string,
  ): Promise<ParsedMcpServer[]> {
    const candidates = [
      joinPlatformPath(homeDir, '.claude.json'),
      joinPlatformPath(homeDir, '.claude', '.mcp.json'),
    ]
    const entries: ParsedMcpServer[] = []
    for (const candidate of candidates) {
      const uri = FileUri.create(candidate)
      if (!(await this.fileService.exists(uri))) {
        continue
      }
      try {
        entries.push(
          ...parseMcpServerEntries(
            await this.readTextFile(uri),
            'json',
            'claude',
          ).map((entry) => ({ ...entry, configPath: candidate })),
        )
      } catch {}
    }
    return entries
  }

  protected async waitForClaudeMcpConfigured(
    homeDir: string,
    launchConfig: RocrateMcpLaunchConfig,
  ): Promise<boolean> {
    const maxAttempts = 20
    const waitMs = 250
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const configured = await this.isClaudeMcpConfigured(homeDir, launchConfig)
      if (configured) {
        return true
      }
      await new Promise((resolve) => setTimeout(resolve, waitMs))
    }
    return false
  }

  protected async executeCommandArgs(
    cwd: string,
    args: string[],
    label: string,
    ignoreFailures = false,
  ): Promise<void> {
    const terminal = await this.terminalService.newTerminal({ cwd: FileUri.create(cwd).toString() })
    await terminal.start()
    await this.waitForTerminalOpen(terminal, 2000)
    try {
      await terminal.executeCommand({ cwd, args })
    } catch (error) {
      if (!ignoreFailures) {
        console.warn('[agent-launcher] command.execute.error', {
          label,
          error: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    } finally {
      setTimeout(() => terminal.dispose(), 3000)
    }
  }

  protected async detectAvailableAgents(): Promise<void> {
    await Promise.all(AGENT_SPECS.map(async (spec) => {
      const additionalDirs = spec.id === 'opencode'
        ? await this.getOpenCodeBinDirs()
        : spec.id === 'antigravity'
          ? await this.getAntigravityBinDirs()
          : []
      let executable = await this.findExecutableInPath(
        spec.executables,
        additionalDirs,
        spec.id === 'opencode' || spec.id === 'antigravity' || (isWindows && spec.id === 'codex'),
      )
      if (!executable && (await this.hasAgentMarker(spec))) {
        executable = spec.executables[0]
      }
      if (executable) {
        sharedAvailableAgents.set(spec.id, executable)
      }
    }))
  }

  protected async findExecutableInPath(
    candidates: string[],
    additionalDirs: string[] = [],
    preserveAbsolutePath = false,
  ): Promise<string | undefined> {
    const abs = await this.findExecutableAbsolutePath(candidates, additionalDirs)
    if (preserveAbsolutePath) {
      return abs
    }
    return abs
      ? basenamePlatformPath(abs).replace(/\.(exe|cmd|bat)$/i, '')
      : undefined
  }

  protected async findExecutableAbsolutePath(
    candidates: string[],
    additionalDirs: string[] = [],
  ): Promise<string | undefined> {
    // The isolated Electron renderer has no process.env. Read the backend's
    // environment so installations outside the common bin directories are found.
    const pathValue = (await this.getEnvironmentValue('PATH')) ?? ''
    const dirs = [
      ...new Set([
        ...pathValue.split(isWindows ? ';' : ':'),
        ...additionalDirs,
        ...this.getCommonBinDirs(),
      ]),
    ].filter((dir) =>
      isWindows
        ? /^[a-zA-Z]:[\\/]/.test(dir) || /^\\\\/.test(dir)
        : dir.startsWith('/'),
    )
    const exts = isWindows ? ['.exe', '.cmd', '.bat', ''] : ['']

    for (const dir of dirs) {
      for (const candidate of candidates) {
        for (const ext of exts) {
          const full = joinPlatformPath(dir, candidate + ext)
          if (await this.fileService.exists(FileUri.create(full))) return full
        }
      }
    }
    return undefined
  }

  /**
   * Returns every documented OpenCode install directory plus the Windows npm global bin.
   * The executable itself is checked before OpenCode is exposed in the menu.
   */
  protected async getOpenCodeBinDirs(): Promise<string[]> {
    const homes = this.getHomeDirs()
    const [installDir, xdgBinDir, appData, npmPrefix] = await Promise.all([
      this.getEnvironmentValue('OPENCODE_INSTALL_DIR'),
      this.getEnvironmentValue('XDG_BIN_DIR'),
      this.getEnvironmentValue('APPDATA'),
      this.getEnvironmentValue('npm_config_prefix'),
    ])
    return [
      installDir,
      xdgBinDir,
      ...homes.map((home) => joinPlatformPath(home, 'bin')),
      ...homes.map((home) => joinPlatformPath(home, '.opencode', 'bin')),
      isWindows && appData ? joinPlatformPath(appData, 'npm') : undefined,
      ...(isWindows
        ? homes.map((home) => joinPlatformPath(home, 'AppData', 'Roaming', 'npm'))
        : []),
      npmPrefix
        ? isWindows
          ? npmPrefix
          : joinPlatformPath(npmPrefix, 'bin')
        : undefined,
    ].filter((directory): directory is string => !!directory)
  }

  protected async getAntigravityBinDirs(): Promise<string[]> {
    if (!isWindows) {
      return this.getHomeDirs().map((home) => joinPlatformPath(home, '.local', 'bin'))
    }
    const localAppData = await this.getEnvironmentValue('LOCALAPPDATA')
    return [
      ...(localAppData ? [joinPlatformPath(localAppData, 'agy', 'bin')] : []),
      ...this.getHomeDirs().map((home) => joinPlatformPath(home, 'AppData', 'Local', 'agy', 'bin')),
    ]
  }

  protected async getEnvironmentValue(name: string): Promise<string | undefined> {
    const processValue = (globalThis as any).process?.env?.[name]
    if (processValue) {
      return processValue
    }
    try {
      return (await this.envVariablesServer.getValue(name))?.value
    } catch {
      return undefined
    }
  }

  protected async hasAgentMarker(spec: AgentSpec): Promise<boolean> {
    if (!spec.markerPaths) return false
    const homes = this.getHomeDirs()
    for (const home of homes) {
      for (const marker of spec.markerPaths) {
        if (
          await this.fileService.exists(FileUri.create(joinPlatformPath(home, marker)))
        ) {
          return true
        }
      }
    }
    return false
  }

  protected getHomeDirs(): string[] {
    const env = (globalThis as any).process?.env
    return [this.homeDirPath, env?.HOME, env?.USERPROFILE].filter(
      (value): value is string => !!value,
    )
  }

  protected getElectronRuntimePaths(): { resourcesPath?: string; execPath?: string } {
    const processValue = (globalThis as any).process
    return {
      resourcesPath: processValue?.resourcesPath,
      execPath: processValue?.execPath,
    }
  }

  protected getProcessPlatform(...pathHints: Array<string | undefined>): NodeJS.Platform {
    const platform = (globalThis as any).process?.platform as NodeJS.Platform | undefined
    const hasWindowsPath = pathHints.some(
      (value) =>
        !!value &&
        (/^\/?[a-zA-Z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value)),
    )
    if (isWindows || hasWindowsPath) {
      return 'win32'
    }
    if (platform === 'darwin' || platform === 'linux') {
      return platform
    }
    return 'darwin'
  }

  protected normalizePlatformPath(
    value: string | undefined,
    platform: NodeJS.Platform,
  ): string | undefined {
    if (platform === 'win32' && value && /^\/[a-zA-Z]:[\\/]/.test(value)) {
      return value.slice(1)
    }
    return value
  }

  protected async loadHomeDirPath(): Promise<void> {
    try {
      const uri = await this.envVariablesServer.getHomeDirUri()
      if (uri) this.homeDirPath = new URI(uri).path.fsPath()
    } catch {}
  }

  protected getCommonBinDirs(): string[] {
    const home = this.getHomeDirs()[0]
    if (!isWindows) {
      return [
        home ? `${home}/.volta/bin` : '',
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/usr/bin',
      ].filter(Boolean)
    }
    return [home ? `${home}\\.local\\bin` : '', 'C:\\Program Files\\nodejs'].filter(
      Boolean,
    )
  }

  protected async readTextFile(uri: URI): Promise<string> {
    return (await this.fileService.read(uri)).value.toString()
  }

  protected waitForTerminalOpen(
    terminal: TerminalWidget,
    timeout: number,
  ): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, timeout)
      terminal.onDidOpen(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
}
