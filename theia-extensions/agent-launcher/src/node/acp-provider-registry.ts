// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  NATIVE_AGENT_PROVIDER_IDS,
  NATIVE_AGENT_PROVIDER_LABELS,
  NativeAgentProvider,
  NativeAgentProviderStatus,
} from '../common/native-agent-protocol'
import { AcpAgentLaunchConfig } from './acp-agent-adapter'

/**
 * Local ACP provider registry for embedded chat (#27724 checkpoint 2).
 *
 * Every provider is described by how its ACP entry point is discovered on the
 * user's machine. Detection is a pure function of an {@link AcpDetectionContext}
 * (environment snapshot plus an existence check), so it is independently
 * testable and never infers availability from agent settings folders, never
 * from an installed underlying CLI without its ACP entry point, and never
 * installs or downloads anything.
 */

/** Environment snapshot plus filesystem view used for detection. */
export interface AcpDetectionContext {
  platform: NodeJS.Platform
  env: Readonly<Record<string, string | undefined>>
  homeDir?: string
  /** Returns true when the given absolute path exists (and is executable). */
  exists(absolutePath: string): boolean
}

/**
 * A resolved provider launch. Extends the shared ACP launch configuration
 * with how the entry point was found and the provider's sign-in/install
 * instructions so failures stay actionable.
 */
export interface DetectedAcpProviderLaunch extends AcpAgentLaunchConfig {
  readonly provider: NativeAgentProvider
  /** `path` search, an explicitly `configured` local path, or `bundled`. */
  readonly source: 'path' | 'configured' | 'bundled'
  /** Provider-specific sign-in instructions for authentication failures. */
  readonly loginInstructions: string
  /** Install hint shown when the entry point is missing. */
  readonly installHint: string
}

export interface AcpProviderDescriptor {
  readonly id: NativeAgentProvider
  readonly label: string
  /** Executable-name candidates for the ACP entry point itself. */
  readonly executables: readonly string[]
  /** Fixed arguments appended after the resolved executable. */
  readonly args: readonly string[]
  /**
   * Environment merged over the backend environment for the provider
   * process. Reserved for launch requirements of the embedded chat itself;
   * tool-level approval prompts stay active and user credentials are never
   * set here. Workspace trust is deliberately not injected: a variable
   * like Gemini CLI's `GEMINI_CLI_TRUST_WORKSPACE` bypasses the user's
   * explicit trust decision and loads crate-local hooks, settings,
   * commands, and extra MCP servers before the user consented, so agents
   * keep their own trust mechanism and the inherited environment as the
   * user supplied it.
   */
  readonly env?: Readonly<Record<string, string>>
  /** Additional directories searched after PATH. */
  readonly extraBinDirs?: (context: AcpDetectionContext) => string[]
  /**
   * Companion executables the entry point needs at runtime (for example
   * `pi-acp` launches `pi`). When one cannot be resolved, detection reports
   * the entry point as unusable and the install hint names the companion.
   */
  readonly requiredCompanions?: readonly string[]
  /**
   * Launch environment derived from the resolved companion executables —
   * for example `pi-acp` must launch the exact `pi` binary detection found,
   * not whatever a differently-configured child PATH would resolve. Called
   * with each companion's resolved absolute path, keyed by executable name;
   * the result is merged over {@link env} for the provider process only.
   */
  readonly companionEnv?: (
    companions: Record<string, string>,
    context: AcpDetectionContext,
  ) => Record<string, string>
  /** Sign-in instructions surfaced on authentication failures. */
  readonly loginInstructions: string
  /** Install hint surfaced when the entry point is not detected. */
  readonly installHint: string
  /**
   * Setup hint for agents that gate crate-local capabilities behind their
   * own workspace-trust mechanism. Appended to the provider's availability
   * detail and to launch failures or agent output that report an untrusted
   * workspace. RocKIT itself never grants the trust — the hint explains
   * how the user grants it with the agent's own mechanism.
   */
  readonly workspaceTrustHint?: string
  /**
   * False while the provider has not passed the live acceptance checks
   * (streamed turn, cancellation, RO-Crate MCP round trip, close cleanup)
   * against an observed published release through the shared ACP client.
   * The plan's rule: a blocked provider has no enabled embedded chat entry
   * until its acceptance checks pass, so a detected-but-blocked provider is
   * reported unavailable with {@link blocker} as the reason.
   */
  readonly acceptanceReady?: boolean
  /** Named, reproducible blocker while {@link acceptanceReady} is false. */
  readonly blocker?: string
  /**
   * True when a launch resolved through `resolveConfigured` (an explicitly
   * configured local entry point) is accepted even though the PATH-detected
   * stock installation stays blocked. Reserved for providers whose stock
   * release fails one acceptance check that an explicitly configured,
   * independently verified build passes; the backend still verifies the
   * configured build's wire advertisement before any prompt, so the opt-in
   * never widens what runs unnoticed.
   */
  readonly configuredLaunchAccepted?: boolean
  /**
   * Extra sentence appended to the provider's availability detail when it
   * is available, explaining launch requirements the user should know
   * (for example a connect-time verification the backend performs).
   */
  readonly availabilityNote?: string
  /**
   * Explicitly configured local launch (for example a source checkout).
   * When present it takes precedence over executable search.
   */
  readonly resolveConfigured?: (
    context: AcpDetectionContext,
  ) => DetectedAcpProviderLaunch | undefined
}

/** Environment variable holding the DeepSeek Harness source checkout. */
export const DEEPSEEK_CHECKOUT_ENV_VAR = 'ROCKIT_ACP_DEEPSEEK_CHECKOUT'

/**
 * Environment variable holding the explicitly configured local Pi ACP
 * adapter entry point (#27724). The stock npm `pi-acp` accepts the ACP
 * `mcpServers` and never wires them to the agent, so PATH-detected stock
 * installs stay gated; this opt-in names an exact installed adapter build
 * that forwards them, and the backend verifies that build's wire
 * advertisement before any prompt.
 */
export const PI_ADAPTER_ENV_VAR = 'ROCKIT_ACP_PI_ADAPTER'

function homeJoin(home: string | undefined, ...segments: string[]): string[] {
  return home ? [path.join(home, ...segments)] : []
}

function npmGlobalBinDirs(context: AcpDetectionContext): string[] {
  const { env, homeDir } = context
  const dirs: string[] = []
  const npmPrefix = env.npm_config_prefix
  if (npmPrefix) {
    dirs.push(context.platform === 'win32' ? npmPrefix : path.join(npmPrefix, 'bin'))
  }
  if (context.platform === 'win32') {
    if (env.APPDATA) {
      dirs.push(path.join(env.APPDATA, 'npm'))
    }
    dirs.push(...homeJoin(homeDir, 'AppData', 'Roaming', 'npm'))
  } else {
    dirs.push('/usr/local/bin', ...homeJoin(homeDir, '.local', 'bin'))
  }
  return dirs
}

function commonBinDirs(context: AcpDetectionContext): string[] {
  const { homeDir } = context
  if (context.platform === 'win32') {
    return [...homeJoin(homeDir, '.local', 'bin'), 'C:\\Program Files\\nodejs']
  }
  return [
    ...homeJoin(homeDir, '.volta', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ]
}

/** OpenCode's documented install directories plus the Windows npm bin. */
function openCodeBinDirs(context: AcpDetectionContext): string[] {
  const { env, homeDir } = context
  return [
    ...(env.OPENCODE_INSTALL_DIR ? [env.OPENCODE_INSTALL_DIR] : []),
    ...(env.XDG_BIN_DIR ? [env.XDG_BIN_DIR] : []),
    ...homeJoin(homeDir, 'bin'),
    ...homeJoin(homeDir, '.opencode', 'bin'),
    ...npmGlobalBinDirs(context),
  ]
}

/** Resolves the DeepSeek Harness launch from the configured checkout. */
function resolveDeepSeekConfigured(
  context: AcpDetectionContext,
): DetectedAcpProviderLaunch | undefined {
  const checkout = context.env[DEEPSEEK_CHECKOUT_ENV_VAR]
  if (!checkout) {
    return undefined
  }
  if (!context.exists(checkout)) {
    return undefined
  }
  // The harness checkout is the process working directory; the crate
  // directory travels separately in ACP session setup.
  const pnpm = findExecutableInDirs(context, ['pnpm'], [
    ...parsePathEntries(context.env.PATH ?? '', context.platform),
    ...commonBinDirs(context),
  ])
  if (!pnpm) {
    return undefined
  }
  return {
    provider: 'deepseek',
    command: pnpm,
    args: ['dsh', '--profile', 'acp'],
    processCwd: checkout,
    label: 'DeepSeek Harness ACP entry point',
    source: 'configured',
    loginInstructions: 'Sign in to the DeepSeek Harness checkout as described in its README.',
    installHint: `Set ${DEEPSEEK_CHECKOUT_ENV_VAR} to a DeepSeek Harness source checkout with dependencies installed.`,
  }
}

/**
 * Launch environment that makes the resolved `pi` companion deterministic
 * for the pi-acp adapter process: the verified MCP-forwarding builds honor
 * `PI_ACP_PI_COMMAND` with the exact executable path, and any build that
 * spawns `pi` by name resolves the same binary because the exact resolved
 * directory is prepended to the child PATH (the inherited PATH is otherwise
 * untouched).
 */
function piCompanionEnv(
  piCommand: string | undefined,
  context: AcpDetectionContext,
): Record<string, string> {
  if (!piCommand) {
    return {}
  }
  const env: Record<string, string> = { PI_ACP_PI_COMMAND: piCommand }
  const dir = path.dirname(piCommand)
  const inherited = context.env.PATH
  env.PATH =
    inherited === undefined ? dir : `${dir}${pathDelimiter(context.platform)}${inherited}`
  return env
}

/**
 * Resolves the Pi launch from the explicitly configured adapter entry point.
 * The value must be an absolute path to an executable adapter entry (for
 * example the `pi-acp` bin of an installed MCP-forwarding build); the `pi`
 * runtime companion is required the same way as for a PATH-detected install,
 * and the launch carries the companion environment so the adapter starts the
 * exact `pi` binary detection resolved. The backend verifies the adapter's
 * wire advertisement before any prompt, so pointing this at the stock npm
 * pi-acp fails closed with an actionable error instead of silently dropping
 * the RO-Crate MCP servers.
 */
function resolvePiConfigured(
  context: AcpDetectionContext,
): DetectedAcpProviderLaunch | undefined {
  const adapterPath = context.env[PI_ADAPTER_ENV_VAR]
  if (!adapterPath || !isAbsoluteForPlatform(adapterPath, context.platform)) {
    return undefined
  }
  if (!context.exists(adapterPath)) {
    return undefined
  }
  return {
    provider: 'pi',
    command: adapterPath,
    args: [],
    label: 'Pi ACP adapter (configured)',
    source: 'configured',
    // The honest runtime distinguishing capability: only a build that
    // forwards ACP session MCP servers advertises it on the wire, so the
    // backend refuses the stock adapter before any prompt.
    requireSessionMcpServers: true,
    loginInstructions:
      'Configure a Pi model provider with credentials (for example an API key in ~/.pi/agent/models.json or the environment); see the Pi coding agent documentation.',
    installHint: `Set ${PI_ADAPTER_ENV_VAR} to the executable entry point of a pi-acp build that forwards ACP session MCP servers to the Pi agent (the stock npm pi-acp does not).`,
  }
}

export const ACP_PROVIDER_DESCRIPTORS: readonly AcpProviderDescriptor[] = [
  {
    id: 'codex',
    label: NATIVE_AGENT_PROVIDER_LABELS.codex,
    // RocKIT bundles the Codex ACP adapter; no local installation needed.
    executables: [],
    args: [],
    loginInstructions: 'Sign in to Codex with `codex login` in a terminal.',
    installHint: 'Codex is bundled with RocKIT.',
  },
  {
    id: 'claude',
    label: NATIVE_AGENT_PROVIDER_LABELS.claude,
    // The installed ACP adapter, not the Claude CLI and not ~/.claude.
    // The current published release lives in the @agentclientprotocol
    // scope; the unscoped `claude-agent-acp` package stopped at 0.100.3.
    // That old release still answers the `session/cancel` notification
    // (Stop works; the supervisor's rerun of the real 0.100.3 through the
    // fixture/MCP harness passed 7/7 — the earlier -32601 was observed for
    // request-style cancellation, which the ACP spec and RocKIT do not
    // use), so it is a recommendation, not a Stop blocker.
    executables: ['claude-agent-acp'],
    args: [],
    extraBinDirs: npmGlobalBinDirs,
    availabilityNote:
      'the unscoped claude-agent-acp package stopped at 0.100.3; installing the adapter from the @agentclientprotocol scope is recommended (the maintained release with the newer fixes). Stop keeps working in the old unscoped 0.100.3 through the session/cancel notification.',
    loginInstructions: 'Sign in to Claude with `claude login` in a terminal.',
    installHint:
      'Install the Claude ACP adapter: npm install -g @agentclientprotocol/claude-agent-acp',
  },
  {
    id: 'opencode',
    label: NATIVE_AGENT_PROVIDER_LABELS.opencode,
    executables: ['opencode'],
    args: ['acp'],
    extraBinDirs: openCodeBinDirs,
    loginInstructions: 'Sign in to OpenCode with `opencode auth login` in a terminal.',
    installHint: 'Install OpenCode from https://opencode.ai/docs/ (its ACP entry point is `opencode acp`).',
  },
  {
    id: 'gemini',
    label: NATIVE_AGENT_PROVIDER_LABELS.gemini,
    executables: ['gemini', 'gemini-cli'],
    args: ['--acp'],
    // Gemini CLI gates crate-local settings, commands, hooks, and the
    // stdio MCP servers passed in ACP session setup behind its own folder
    // trust (enabled by default in the observed release): an untrusted
    // crate runs in a restricted mode that silently skips them. RocKIT
    // never grants that trust itself — no GEMINI_CLI_TRUST_WORKSPACE
    // injection, no trustedFolders.json writes — so the user's own trust
    // decision (or an explicitly supplied environment variable, inherited
    // from the environment RocKIT runs in) governs, and agent output that
    // reports an untrusted folder is answered with the hint below.
    workspaceTrustHint:
      'Run `gemini` in the crate directory once and choose "Trust folder" (Gemini CLI saves the decision in ~/.gemini/trustedFolders.json), or set GEMINI_CLI_TRUST_WORKSPACE=true in the environment RocKIT inherits, then reopen the chat.',
    extraBinDirs: npmGlobalBinDirs,
    loginInstructions:
      'Sign in to Gemini CLI with `gemini` in a terminal and finish the OAuth flow, or set GEMINI_API_KEY.',
    installHint: 'Install Gemini CLI: npm install -g @google/gemini-cli',
  },
  {
    id: 'qwen',
    label: NATIVE_AGENT_PROVIDER_LABELS.qwen,
    executables: ['qwen', 'qwen-code'],
    args: ['--acp'],
    extraBinDirs: npmGlobalBinDirs,
    loginInstructions:
      'Run `qwen` in a terminal and use /auth (Qwen account or an API-key provider), or export the provider credentials your settings.json modelProviders entry names.',
    installHint: 'Install Qwen Code: npm install -g @qwen-code/qwen-code',
  },
  {
    id: 'deepseek',
    label: NATIVE_AGENT_PROVIDER_LABELS.deepseek,
    executables: [],
    args: [],
    resolveConfigured: resolveDeepSeekConfigured,
    loginInstructions:
      'Configure the DeepSeek API key in the harness checkout as described in its README (DEEPSEEK_API_KEY, or the provider route your profile composes).',
    installHint: `Set ${DEEPSEEK_CHECKOUT_ENV_VAR} to a DeepSeek Harness source checkout with dependencies installed and built (launch: pnpm dsh --profile acp).`,
    // #27724 checkpoint 4: the ACP server (verified against the published
    // @deepseek-ai/dsh 0.2.2-rc.5 release) negotiates v1, sets up sessions
    // with the RO-Crate MCP server, cancels running turns, and completes a
    // real read_crate round trip — but its automation-only surface reports
    // committed messages, not incremental agent_message_chunk updates, so
    // the plan's streaming acceptance check cannot pass. Round 2 confirmed
    // the same in 0.2.3-alpha.2 (updates.ts still derives every ACP update
    // from committed session events) and linked the upstream discussion
    // where other ACP hosts report the same gap; upstream has not shipped
    // an incremental mode. RocKIT never synthesizes streaming from the
    // committed messages.
    acceptanceReady: false,
    blocker:
      'its ACP server reports whole committed messages instead of incremental streaming updates, so the live streaming acceptance check cannot pass (probed against @deepseek-ai/dsh 0.2.2-rc.5 and 0.2.3-alpha.2; upstream tracks the gap in https://github.com/deepseek-ai/deepseek-harness/discussions/9928; see docs/acp-provider-probes-27724.md)',
  },
  {
    id: 'zcode',
    label: NATIVE_AGENT_PROVIDER_LABELS.zcode,
    executables: ['zcode-acp-server'],
    args: [],
    extraBinDirs: npmGlobalBinDirs,
    loginInstructions:
      'Sign in to the ZCode desktop app once so ~/.zcode/v2/config.json exists; the bridge reads its GLM credentials from there. Hosted credentials are required: the backend has no local model path a custom provider can fill.',
    installHint:
      'Install the ZCode ACP server: npm install -g zcode-acp-server. It also needs the headless ZCode CLI, which ships inside the ZCode desktop app (Linux: the official .deb carries it at opt/ZCode/resources/glm/zcode.cjs; found via ZCODE_BIN, PATH, or the app bundle).',
    // #27724 round 2: the npm bridge installs on Linux and the official
    // ZCode 4.0.0 desktop .deb carries the headless CLI 0.18.0 it needs
    // (ZCODE_BIN), so platform is NOT the blocker: initialize negotiates
    // ACP v1 and session setup carries the ACP MCP server. What stops
    // acceptance is authentication — every turn needs the app's hosted GLM
    // credentials, and a custom local model provider cannot be injected
    // (the app-server's personal provider registry does not ingest it) —
    // plus the bridge's default new-session mode is the unrestricted
    // "yolo" with no manual permission choice RocKIT could switch to.
    acceptanceReady: false,
    blocker:
      'turns require the ZCode desktop app\u2019s hosted GLM credentials and no local model can be substituted (probe with the official Linux 4.0.0 .deb CLI 0.18.0: session setup accepted the ACP MCP server, but the custom provider was not ingested), and its default session mode is the unrestricted yolo mode with no manual permission choice; see docs/acp-provider-probes-27724.md',
  },
  {
    id: 'pi',
    label: NATIVE_AGENT_PROVIDER_LABELS.pi,
    executables: ['pi-acp'],
    args: [],
    extraBinDirs: npmGlobalBinDirs,
    // pi-acp is only a bridge: it spawns `pi --mode rpc`, so the Pi coding
    // agent itself must be installed next to the adapter. The launch points
    // the adapter at the exact resolved `pi` binary (PI_ACP_PI_COMMAND is
    // honored by the verified MCP-forwarding builds; the resolved directory
    // is also prepended to the child PATH for builds that spawn by name).
    requiredCompanions: ['pi'],
    companionEnv: (companions, context) => piCompanionEnv(companions.pi, context),
    resolveConfigured: resolvePiConfigured,
    loginInstructions:
      'Configure a Pi model provider with credentials (for example an API key in ~/.pi/agent/models.json or the environment); see the Pi coding agent documentation.',
    installHint:
      'Install the Pi ACP adapter and the Pi coding agent: npm install -g pi-acp @earendil-works/pi-coding-agent, or set ROCKIT_ACP_PI_ADAPTER to the entry point of an installed MCP-forwarding pi-acp build.',
    availabilityNote:
      'discovered but unverified: the first connection must still confirm this build forwards ACP session MCP servers to the Pi agent before any prompt is sent (the v1 http advertisement is the pinned-build discriminator, not itself proof of stdio forwarding); the stock pi-acp does not forward them and is refused at connect time.',
    // #27724 checkpoint 4: the stock npm pi-acp 0.0.35 accepts the ACP
    // mcpServers and never wires them to the model — the RO-Crate MCP
    // round trip cannot pass (the adapter README documents the same
    // limitation). Round 2 verified an independently maintained port of
    // upstream PR #164 (toonvd/pi-acp commit da62bb7) that mounts the
    // session/new MCP servers on the pi process through a bundled
    // extension bridge: 7/7 live checks against stock pi 1.7.0 (see
    // docs/acp-provider-probes-27724.md). Only an explicitly configured
    // installation of such a build is accepted, and the backend requires
    // its wire advertisement (mcpCapabilities.http) before any prompt;
    // PATH-detected stock pi-acp stays disabled.
    acceptanceReady: false,
    configuredLaunchAccepted: true,
    blocker:
      'the stock pi-acp accepts MCP servers in ACP session setup but does not wire them to the Pi agent, so the RO-Crate MCP tool round trip cannot pass; an MCP-forwarding build can be enabled by pointing ROCKIT_ACP_PI_ADAPTER at its entry point (verified: the pi-acp PR #164 port; see docs/acp-provider-probes-27724.md)',
  },
]

const DESCRIPTORS_BY_ID = new Map<NativeAgentProvider, AcpProviderDescriptor>(
  ACP_PROVIDER_DESCRIPTORS.map((descriptor) => [descriptor.id, descriptor]),
)

export function getAcpProviderDescriptor(provider: NativeAgentProvider): AcpProviderDescriptor {
  const descriptor = DESCRIPTORS_BY_ID.get(provider)
  if (!descriptor) {
    throw new Error(`Unknown ACP provider: ${provider}`)
  }
  return descriptor
}

/**
 * The provider's named acceptance blocker, or undefined when its embedded
 * chat is enabled. Shared by the availability scan and the launch path so
 * the UI gate and the backend refuse a blocked provider for the same
 * reason.
 *
 * When the resolved launch is passed, a provider whose PATH-detected stock
 * installation is blocked can still accept its explicitly configured entry
 * point (`configuredLaunchAccepted`): the opt-in is the user naming an
 * exact installed build, and the backend verifies that build's wire
 * advertisement before any prompt, so acceptance never widens silently.
 */
export function getAcpAcceptanceBlocker(
  provider: NativeAgentProvider,
  launch?: DetectedAcpProviderLaunch,
): string | undefined {
  const descriptor = getAcpProviderDescriptor(provider)
  if (descriptor.acceptanceReady === false) {
    if (launch?.source === 'configured' && descriptor.configuredLaunchAccepted) {
      return undefined
    }
    return descriptor.blocker ?? 'its live acceptance checks have not passed.'
  }
  return undefined
}

function isWindowsPlatform(platform: NodeJS.Platform): boolean {
  return platform === 'win32'
}

function pathDelimiter(platform: NodeJS.Platform): string {
  return isWindowsPlatform(platform) ? ';' : ':'
}

function isAbsoluteForPlatform(value: string, platform: NodeJS.Platform): boolean {
  if (isWindowsPlatform(platform)) {
    return /^[a-zA-Z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value)
  }
  return value.startsWith('/')
}

/**
 * Search directories in resolution order: PATH entries first (in order), then
 * provider-specific directories, then common bin directories. Duplicates are
 * removed while preserving order, so an installation with multiple matching
 * executables resolves deterministically to the first PATH hit.
 */
export function acpSearchDirs(
  descriptor: AcpProviderDescriptor,
  context: AcpDetectionContext,
): string[] {
  const dirs = [
    ...parsePathEntries(context.env.PATH ?? '', context.platform),
    ...(descriptor.extraBinDirs?.(context) ?? []),
    ...commonBinDirs(context),
  ]
  return [...new Set(dirs)].filter((dir) => isAbsoluteForPlatform(dir, context.platform))
}

/**
 * Splits a PATH value into its entries. Entries may be wrapped in matching
 * quotes (for example a Windows PATH of `"C:\Program Files\nodejs";C:\bin`
 * or a shell-quoted POSIX entry), so one layer of matching single or double
 * quotes is stripped and surrounding whitespace trimmed before the entry is
 * used as a directory.
 */
export function parsePathEntries(pathValue: string, platform: NodeJS.Platform): string[] {
  return pathValue
    .split(pathDelimiter(platform))
    .map((entry) => entry.trim())
    .map((entry) =>
      entry.length > 1 &&
      ((entry.startsWith('"') && entry.endsWith('"')) ||
        (entry.startsWith("'") && entry.endsWith("'")))
        ? entry.slice(1, -1)
        : entry,
    )
    .filter(Boolean)
}

function executableExtensions(platform: NodeJS.Platform): string[] {
  return isWindowsPlatform(platform) ? ['.exe', '.cmd', '.bat', ''] : ['']
}

function findExecutableInDirs(
  context: AcpDetectionContext,
  candidates: readonly string[],
  dirs: readonly string[],
): string | undefined {
  const extensions = executableExtensions(context.platform)
  const uniqueDirs = [...new Set(dirs)].filter((dir) =>
    isAbsoluteForPlatform(dir, context.platform),
  )
  for (const dir of uniqueDirs) {
    for (const candidate of candidates) {
      for (const ext of extensions) {
        const full = path.join(dir, `${candidate}${ext}`)
        if (context.exists(full)) {
          return full
        }
      }
    }
  }
  return undefined
}

/**
 * Detects one provider's usable local ACP entry point. Resolves the exact
 * absolute path (Windows shims and spaced paths included), keeps the
 * executable path separate from the fixed arguments, and requires every
 * runtime companion executable (`requiredCompanions`) to resolve as well —
 * however the entry point was found: an explicitly configured adapter
 * whose underlying agent is missing cannot run a turn either. Resolved
 * companions feed {@link AcpProviderDescriptor.companionEnv}, so the launch
 * points at the exact companion binaries detection found.
 */
export function detectAcpProviderLaunch(
  provider: NativeAgentProvider,
  context: AcpDetectionContext,
): DetectedAcpProviderLaunch | undefined {
  const descriptor = getAcpProviderDescriptor(provider)
  const searchDirs = acpSearchDirs(descriptor, context)
  // Every companion resolves to its own exact path; one missing companion
  // makes the launch unusable, whatever found it.
  const companions: Record<string, string> = {}
  let missingCompanions = false
  for (const name of descriptor.requiredCompanions ?? []) {
    const resolved = findExecutableInDirs(context, [name], searchDirs)
    if (resolved) {
      companions[name] = resolved
    } else {
      missingCompanions = true
    }
  }
  const companionEnv = missingCompanions
    ? undefined
    : descriptor.companionEnv?.(companions, context)
  const configured = descriptor.resolveConfigured?.(context)
  if (configured) {
    if (missingCompanions) {
      return undefined
    }
    return companionEnv
      ? { ...configured, env: { ...configured.env, ...companionEnv } }
      : configured
  }
  if (!descriptor.executables.length) {
    return undefined
  }
  const command = findExecutableInDirs(context, descriptor.executables, searchDirs)
  if (!command) {
    return undefined
  }
  if (missingCompanions) {
    return undefined
  }
  const env = { ...descriptor.env, ...companionEnv }
  return {
    provider,
    command,
    args: [...descriptor.args],
    ...(Object.keys(env).length ? { env } : {}),
    ...(descriptor.workspaceTrustHint
      ? { workspaceTrustHint: descriptor.workspaceTrustHint }
      : {}),
    label: `${descriptor.label} ACP entry point`,
    source: 'path',
    loginInstructions: descriptor.loginInstructions,
    installHint: descriptor.installHint,
  }
}

/** True when the provider's entry-point executable itself resolves. */
function entryPointInstalled(
  descriptor: AcpProviderDescriptor,
  context: AcpDetectionContext,
): boolean {
  // An explicitly configured entry point counts as installed too, so a
  // configured adapter with a missing runtime companion is reported the
  // same way as a PATH-detected one.
  if (descriptor.resolveConfigured?.(context)) {
    return true
  }
  if (!descriptor.executables.length) {
    return false
  }
  return Boolean(
    findExecutableInDirs(context, descriptor.executables, acpSearchDirs(descriptor, context)),
  )
}

/** True when every runtime companion executable resolves. */
function companionsInstalled(
  descriptor: AcpProviderDescriptor,
  context: AcpDetectionContext,
): boolean {
  if (!descriptor.requiredCompanions?.length) {
    return true
  }
  const searchDirs = acpSearchDirs(descriptor, context)
  return descriptor.requiredCompanions.every((name) =>
    Boolean(findExecutableInDirs(context, [name], searchDirs)),
  )
}

/** Detection result for every registered provider, in registry order. */
export function detectAcpProviderStatuses(
  context: AcpDetectionContext,
): NativeAgentProviderStatus[] {
  return NATIVE_AGENT_PROVIDER_IDS.map((provider) => {
    if (provider === 'codex') {
      return {
        provider,
        label: NATIVE_AGENT_PROVIDER_LABELS.codex,
        available: true,
        detail: 'Bundled with RocKIT',
      }
    }
    const descriptor = getAcpProviderDescriptor(provider)
    const launch = detectAcpProviderLaunch(provider, context)
    if (!launch) {
      // An entry point whose runtime companion is missing stays unusable;
      // name the companion instead of the adapter the user did install.
      if (entryPointInstalled(descriptor, context) && !companionsInstalled(descriptor, context)) {
        return {
          provider,
          label: descriptor.label,
          available: false,
          detail: `Entry point found, but its runtime is missing: install ${descriptor.requiredCompanions!.join(
            ', ',
          )} (${descriptor.installHint})`,
        }
      }
      return {
        provider,
        label: descriptor.label,
        available: false,
        detail: descriptor.installHint,
      }
    }
    const blocker = getAcpAcceptanceBlocker(provider, launch)
    if (blocker) {
      // Detected, but the provider has not passed its live acceptance
      // checks: no enabled embedded chat entry until it does.
      return {
        provider,
        label: descriptor.label,
        available: false,
        detail: `Entry point detected (${launch.command}${
          launch.args.length ? ` ${launch.args.join(' ')}` : ''
        }), but embedded chat is disabled: ${blocker}`,
      }
    }
    return {
      provider,
      label: descriptor.label,
      available: true,
      detail: [
        `Detected ${launch.source === 'configured' ? 'configured ' : ''}entry point: ${
          launch.command
        }${launch.args.length ? ` ${launch.args.join(' ')}` : ''}`,
        // Providers with their own workspace-trust mechanism carry their
        // setup hint here: the crate stays untrusted until the user grants
        // it, and the hint says how.
        ...(descriptor.workspaceTrustHint ? [`Folder trust: ${descriptor.workspaceTrustHint}`] : []),
        ...(descriptor.availabilityNote ? [descriptor.availabilityNote] : []),
      ].join(' '),
    }
  })
}

/** Builds a detection context from the live backend environment. */
export function liveDetectionContext(): AcpDetectionContext {
  return {
    platform: process.platform,
    env: process.env,
    homeDir: os.homedir(),
    exists: (absolutePath: string): boolean => {
      try {
        // An executable must be an actual file: a directory that happens to
        // carry an executable's name (or a PATH entry pointing at one) must
        // never be chosen as the launch command.
        if (!fs.statSync(absolutePath).isFile()) {
          return false
        }
        fs.accessSync(absolutePath, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK)
        return true
      } catch {
        return false
      }
    },
  }
}
