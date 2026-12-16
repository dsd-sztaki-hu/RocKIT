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
  /** Claude ACP shipped with RocKIT, when its package is present. */
  bundledClaudeAcpEntrypoint?: string
  /** Codex ACP shipped with RocKIT, when its package is present. */
  bundledCodexAcpEntrypoint?: string
  /** Node in development, Electron running as Node in packaged builds. */
  runtimeExecutable?: string
  electronRuntime?: boolean
  /** Returns true when the given absolute path exists (and is executable). */
  exists(absolutePath: string): boolean
  /**
   * Returns true when the given absolute path exists and is a directory.
   * Optional so file-shaped test doubles keep working unchanged; the
   * production context always provides it. Detectors that legitimately
   * resolve a directory (the DeepSeek Harness source checkout) use it,
   * because the is-file {@link exists} predicate rejects directories by
   * design.
   */
  isDirectory?: (absolutePath: string) => boolean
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
  /**
   * Custom resolution for runtime pieces the by-name companion search
   * cannot find, returning them keyed by companion name like the by-name
   * results. The ZCode bridge, for example, spawns a headless CLI that
   * lives at an explicit environment path or inside the desktop app
   * bundle, never under its executable name on PATH. Returning undefined
   * marks a required piece missing, so the launch stays unusable exactly
   * like an unresolved by-name companion.
   */
  readonly resolveCompanions?: (
    context: AcpDetectionContext,
  ) => Record<string, string> | undefined
  /**
   * Context-aware explanation surfaced when a runtime piece is missing:
   * it names what is missing and the actionable fix for this environment
   * (for example a misconfigured explicit path). Falls back to the by-name
   * companion message when absent.
   */
  readonly missingCompanionsHint?: (context: AcpDetectionContext) => string
  /**
   * Mode values verified to auto-approve work on their own, beyond the
   * shared auto/bypass/yolo detection — ZCode's `guarded` (yolo semantics
   * plus a one-time approval on AST-recognized dangerous shell commands)
   * and `edit` (auto-allows file edits), per the official CLI's own
   * permission checker. Copied into the resolved launch so the shared
   * client's manual-approval enforcement classifies them like yolo.
   */
  readonly autoApprovingModeValues?: readonly string[]
  /**
   * Manual permission-mode values verified to ask before acting, in switch
   * preference order — ZCode's `build`, whose real permission round trips
   * were verified live. Copied into the resolved launch; the shared client
   * switches an auto-approving session to the first offered value from
   * this list, and fails closed when the vocabulary offers none.
   */
  readonly manualModeValues?: readonly string[]
  /**
   * Mode values verified safe for a session to already run in without a
   * switch — ZCode's `plan`, read-only planning more restrictive than
   * `build`. Copied into the resolved launch; the shared client preserves
   * a session reporting one of them and never switches to them.
   */
  readonly safeModeValues?: readonly string[]
  /** Sign-in instructions surfaced on authentication failures. */
  readonly loginInstructions: string
  /** Install hint surfaced when the entry point is not detected. */
  readonly installHint: string
  /** Permission-mode policy carried into launches of this provider. */
  readonly manualApprovalPolicy?: AcpAgentLaunchConfig['manualApprovalPolicy']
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

/**
 * Environment variable read by the bundled Claude ACP adapter to override
 * the Claude Code CLI executable it launches. RocKIT ships the adapter but
 * not the native Claude runtime; detection resolves the user's installed
 * CLI and pins it through this variable.
 */
export const CLAUDE_CODE_EXECUTABLE_ENV_VAR = 'CLAUDE_CODE_EXECUTABLE'

/**
 * Environment variable read by the bundled Codex ACP adapter to override
 * the Codex CLI executable it launches. RocKIT ships the adapter but not
 * the native Codex runtime; detection resolves the user's installed CLI
 * and pins it through this variable.
 */
export const CODEX_PATH_ENV_VAR = 'CODEX_PATH'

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
    return [
      ...homeJoin(homeDir, '.local', 'bin'),
      ...homeJoin(homeDir, '.volta', 'bin'),
      'C:\\Program Files\\nodejs',
    ]
  }
  return [
    ...homeJoin(homeDir, '.volta', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ]
}

/** Whether a Windows .cmd/.bat shim cannot be spawned directly as an executable. */
function cliMissingRuntimeHint(
  context: AcpDetectionContext,
  envVar: string,
  options: {
    rejectWindowsShim?: boolean
    installHint: string
  },
): string {
  const explicit = context.env[envVar]?.trim()
  if (explicit) {
    if (!isAbsoluteForPlatform(explicit, context.platform) || !context.exists(explicit)) {
      return (
        `${envVar} is set but does not name an existing absolute file (${explicit}); ` +
        `point it at the executable or unset it so PATH detection is used`
      )
    }
    if (options.rejectWindowsShim && isWindowsCmdShim(explicit, context.platform)) {
      return (
        `${envVar} is set to a Windows .cmd/.bat shim (${explicit}); point it at a ` +
        `directly executable CLI (for example claude.exe) or unset it so PATH detection is used`
      )
    }
  }
  return options.installHint
}

/**
 * Resolves a user-installed agent CLI for an embedded-chat adapter. The
 * explicit environment override the adapter itself honors wins and is
 * validated the same way as the providers' configured launch paths; when
 * unset, the executable is resolved from PATH plus common install locations
 * (including the GUI-launch-safe bin directories the desktop app uses).
 */
function resolveSystemCli(
  context: AcpDetectionContext,
  provider: NativeAgentProvider,
  envVar: string,
  executable: string,
  options: {
    rejectWindowsShim?: boolean
    windowsExtensions?: readonly string[]
  } = {},
): string | undefined {
  const explicit = context.env[envVar]?.trim()
  if (explicit) {
    if (!isAbsoluteForPlatform(explicit, context.platform) || !context.exists(explicit)) {
      return undefined
    }
    if (options.rejectWindowsShim && isWindowsCmdShim(explicit, context.platform)) {
      return undefined
    }
    return explicit
  }
  const dirs = acpSearchDirs(getAcpProviderDescriptor(provider), context)
  const extensions = context.platform === 'win32'
    ? (options.windowsExtensions ?? executableExtensions(context.platform))
    : ['']
  return findExecutableInDirs(context, [executable], dirs, extensions)
}

function resolveClaudeCompanions(context: AcpDetectionContext): Record<string, string> | undefined {
  const claude = resolveSystemCli(context, 'claude', CLAUDE_CODE_EXECUTABLE_ENV_VAR, 'claude', {
    rejectWindowsShim: true,
    // claude-agent-acp spawns this path directly; on Windows only a native
    // executable (not an npm .cmd shim) is directly spawnable.
    windowsExtensions: ['.exe', ''],
  })
  return claude ? { claude } : undefined
}

function resolveCodexCompanions(context: AcpDetectionContext): Record<string, string> | undefined {
  const codex = resolveSystemCli(context, 'codex', CODEX_PATH_ENV_VAR, 'codex')
  return codex ? { codex } : undefined
}

function claudeCompanionEnv(companions: Record<string, string>): Record<string, string> {
  return { [CLAUDE_CODE_EXECUTABLE_ENV_VAR]: companions.claude }
}

function codexCompanionEnv(companions: Record<string, string>): Record<string, string> {
  return { [CODEX_PATH_ENV_VAR]: companions.codex }
}

function claudeMissingRuntimeHint(context: AcpDetectionContext): string {
  return cliMissingRuntimeHint(context, CLAUDE_CODE_EXECUTABLE_ENV_VAR, {
    rejectWindowsShim: true,
    installHint:
      'install Claude Code (2.1.328 or newer) so the `claude` CLI is on PATH, or set ' +
      `${CLAUDE_CODE_EXECUTABLE_ENV_VAR} to the Claude executable; RocKIT includes the ACP adapter`,
  })
}

function codexMissingRuntimeHint(context: AcpDetectionContext): string {
  return cliMissingRuntimeHint(context, CODEX_PATH_ENV_VAR, {
    installHint:
      'install the Codex CLI (`codex`) so it is on PATH, or set ' +
      `${CODEX_PATH_ENV_VAR} to the Codex executable; RocKIT includes the ACP adapter`,
  })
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

/** The desktop installer ships a CLI shim inside its bundled runtime. */
function deepSeekBinDirs(context: AcpDetectionContext): string[] {
  if (context.platform !== 'win32') {
    return npmGlobalBinDirs(context)
  }
  const localAppData = context.env.LOCALAPPDATA ??
    (context.homeDir ? path.join(context.homeDir, 'AppData', 'Local') : undefined)
  const desktopRoots = [
    ...(localAppData ? [path.join(localAppData, 'Programs', 'DeepSeek Harness')] : []),
    path.join(context.env.ProgramFiles ?? 'C:\\Program Files', 'DeepSeek Harness'),
  ]
  return [
    ...npmGlobalBinDirs(context),
    ...desktopRoots.map((root) => path.join(root, 'resources', 'runtime', 'cli', 'bin')),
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
  // The checkout is a source directory, not an executable file: the is-file
  // `exists` predicate rejects directories by design (an executable must be
  // an actual file), so the directory predicate decides here. Contexts
  // without one (file-shaped test doubles) keep the legacy file check. A
  // A configured source checkout takes precedence over an installed dsh;
  // the crate cwd is sent separately during session setup.
  if (!(context.isDirectory?.(checkout) ?? context.exists(checkout))) {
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
    loginInstructions: 'Set DEEPSEEK_API_KEY or configure the provider route in the DSH ACP profile.',
    installHint: `Install @deepseek-ai/dsh or set ${DEEPSEEK_CHECKOUT_ENV_VAR} to a built DeepSeek Harness source checkout.`,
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

/**
 * Environment variable naming the headless ZCode CLI — the published
 * bridge's own contract (`backend/resolve.js`): an explicit value is used
 * verbatim, ahead of every discovery rule, so it is also where RocKIT's
 * detection looks first and what the launch pins (#27724 checkpoint 6).
 */
const ZCODE_BIN_ENV_VAR = 'ZCODE_BIN'

/** Companion key of the resolved headless CLI in the companions record. */
const ZCODE_CLI_COMPANION = 'zcode'

/**
 * Official desktop-app bundle locations of the shipped headless `zcode.cjs`,
 * in the published bridge's own probe order (`backend/resolve.js`
 * `bundledZcodeCandidates`): the app never puts the CLI itself on PATH —
 * its Linux packages put the DESKTOP launcher there under the same name —
 * so a normally installed app is found in its bundle. Two bridge sources
 * stay outside this conservative mirror on purpose: Windows
 * custom-install locations read from the registry (the two standard install
 * roots cover the default installer), and the Linux fallback onto a non-JS
 * `zcode` PATH entry when no bundle exists (in every official package that
 * is the desktop launcher, not the CLI). An install reachable only through
 * those still launches when the user names it with ZCODE_BIN.
 */
function zcodeCliBundleCandidates(context: AcpDetectionContext): string[] {
  if (context.platform === 'win32') {
    const localAppData =
      context.env.LOCALAPPDATA ?? path.join(context.homeDir ?? '', 'AppData', 'Local')
    const programFiles = context.env.ProgramFiles ?? 'C:\\Program Files'
    return [
      path.join(localAppData, 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs'),
      path.join(programFiles, 'ZCode', 'resources', 'glm', 'zcode.cjs'),
    ]
  }
  return [
    '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
    ...homeJoin(
      context.homeDir,
      'Applications',
      'ZCode.app',
      'Contents',
      'Resources',
      'glm',
      'zcode.cjs',
    ),
    // Linux, in the bridge's bundle-gate order.
    '/opt/ZCode/resources/glm/zcode.cjs',
    '/usr/share/zcode/resources/glm/zcode.cjs',
    '/usr/lib/zcode/glm/zcode.cjs',
  ]
}

/**
 * Resolves the headless ZCode CLI the bridge will launch, mirroring the
 * published bridge's own chain (`backend/resolve.js` `discoverZcodeBin`)
 * conservatively:
 *
 * 1. An explicit ZCODE_BIN wins — the bridge uses it verbatim, so detection
 *    requires an existing absolute file the bridge can spawn directly (on
 *    Windows, not a .cmd/.bat shim); anything else is a
 *    misconfiguration reported as a missing runtime, never silently
 *    re-discovered behind the user's configured value.
 * 2. PATH, but only where the bridge's PATH rule is correct: Linux desktop
 *    packages install the GUI launcher as `zcode` on PATH, and the bridge
 *    accepts a PATH hit there only when it is a JS entry — a property an
 *    extension-less PATH name cannot prove without resolving its symlink
 *    target — so Linux relies on the bundle locations (or ZCODE_BIN).
 *    On Windows only a directly spawnable `zcode.exe` counts, because the
 *    bridge launches the pinned non-JS ZCODE_BIN itself with no shell and
 *    Node refuses .cmd/.bat shims there.
 * 3. The official desktop-app bundle locations, in the bridge's order.
 *
 * Returns the exact resolved target, or undefined when the CLI is not
 * resolved on this machine.
 */
function resolveZcodeHeadlessCli(context: AcpDetectionContext): string | undefined {
  const explicit = context.env[ZCODE_BIN_ENV_VAR]?.trim()
  if (explicit) {
    // An explicit value wins — the bridge uses it verbatim — so it must be
    // an existing absolute file the bridge can actually spawn. On Windows
    // that excludes .cmd/.bat shims (the bridge spawns the pinned non-JS
    // ZCODE_BIN itself with no shell and Node refuses them there), which
    // is the same misconfiguration as a missing file: reported as the
    // missing runtime, never silently re-discovered behind the user's
    // configured value.
    return isAbsoluteForPlatform(explicit, context.platform) &&
      context.exists(explicit) &&
      !isWindowsCmdShim(explicit, context.platform)
      ? explicit
      : undefined
  }
  if (context.platform === 'win32') {
    // Windows PATH accepts only a real executable: the published bridge
    // spawns the pinned non-JS ZCODE_BIN directly (`[zcodeBin, app-server,
    // --stdio]`, no shell — `backend/resolve.js`), Node itself refuses
    // .cmd/.bat shims on a direct spawn (CVE-2024-27980), and an
    // extension-less file is not executable on Windows at all. npm-style
    // `zcode.cmd` shims are therefore skipped on purpose and resolution
    // continues to the desktop bundle's `zcode.cjs`, which the bridge runs
    // through an explicit Node.
    const onPath = findExecutableInDirs(
      context,
      ['zcode'],
      parsePathEntries(context.env.PATH ?? '', context.platform),
      ['.exe'],
    )
    if (onPath) {
      return onPath
    }
  } else if (context.platform !== 'linux') {
    const onPath = findExecutableInDirs(
      context,
      ['zcode'],
      parsePathEntries(context.env.PATH ?? '', context.platform),
    )
    if (onPath) {
      return onPath
    }
  }
  return zcodeCliBundleCandidates(context).find((candidate) => context.exists(candidate))
}

/** Resolves the ZCode launch's required runtime piece: the headless CLI. */
function resolveZcodeCompanions(
  context: AcpDetectionContext,
): Record<string, string> | undefined {
  const cli = resolveZcodeHeadlessCli(context)
  return cli ? { [ZCODE_CLI_COMPANION]: cli } : undefined
}

/**
 * The actionable missing-runtime explanation for ZCode: a set-but-broken
 * ZCODE_BIN is named as the misconfiguration it is; anything else means the
 * desktop app (or an explicit CLI path) is simply not installed.
 */
function zcodeMissingRuntimeHint(context: AcpDetectionContext): string {
  const explicit = context.env[ZCODE_BIN_ENV_VAR]?.trim()
  if (explicit) {
    if (isWindowsCmdShim(explicit, context.platform)) {
      return (
        `${ZCODE_BIN_ENV_VAR} is set to a Windows .cmd/.bat shim (${explicit}); the bridge ` +
        'spawns the pinned CLI directly with no shell and Node refuses those shims, so it ' +
        'cannot launch the headless CLI. Point ZCODE_BIN at a directly spawnable entry ' +
        '(for example the desktop bundle zcode.cjs) or unset it so the bundle is used'
      )
    }
    return (
      `${ZCODE_BIN_ENV_VAR} is set but does not name an existing absolute file ` +
      `(${explicit}); point it at the headless ZCode CLI or unset it so the ` +
      'desktop app bundle is used'
    )
  }
  return (
    'install the ZCode desktop app (its bundle carries the headless CLI; the ' +
    `Linux .deb ships it at /opt/ZCode/resources/glm/zcode.cjs) or set ` +
    `${ZCODE_BIN_ENV_VAR} to the CLI`
  )
}

/**
 * Launch environment for the ZCode bridge, built from the resolved headless
 * CLI:
 *
 * - `ZCODE_BIN` pins the exact CLI detection resolved, so the bridge starts
 *   the target detection verified instead of re-resolving after detection
 *   (the same determinism `PI_ACP_PI_COMMAND` gives the Pi adapter). It
 *   never touches provider settings, credentials, or the model:
 *   `ZCODE_HOME`, `ZCODE_PROVIDER`, `ZCODE_MODEL`, and
 *   `ZCODE_ENDPOINT_ORIGIN` stay exactly as the user's environment has
 *   them.
 * - `ZCODE_ACP_MODE=build` is applied only when the user made no
 *   environment choice. The bridge's own precedence reads its user config
 *   (`session.mode`) first, then this variable, then the unrestricted
 *   `yolo` default — so the default replaces only `yolo`, never a user
 *   choice; a user's own `ZCODE_ACP_MODE` flows through the inherited
 *   environment untouched. The shared client's manual-approval enforcement
 *   stays inherited (`require-manual`) with the ZCode vocabulary attached:
 *   a session that still starts auto-approving (yolo, guarded, edit) is
 *   switched to the verified manual `build` before any prompt — failing
 *   setup only when its vocabulary offers no manual choice — and
 *   build-mode sessions surface the bridge's real permission requests
 *   instead (verified live, #27724 checkpoint 6).
 */
function zcodeCompanionEnv(
  companions: Record<string, string>,
  context: AcpDetectionContext,
): Record<string, string> {
  const cli = companions[ZCODE_CLI_COMPANION]
  if (!cli) {
    return {}
  }
  const env: Record<string, string> = { [ZCODE_BIN_ENV_VAR]: cli }
  // An unset or empty variable is no choice: the bridge reads an empty
  // value as unset and falls back to yolo, the default this replaces.
  if (!context.env.ZCODE_ACP_MODE) {
    env.ZCODE_ACP_MODE = 'build'
  }
  return env
}

export const ACP_PROVIDER_DESCRIPTORS: readonly AcpProviderDescriptor[] = [
  {
    id: 'codex',
    label: NATIVE_AGENT_PROVIDER_LABELS.codex,
    // RocKIT ships the Codex ACP adapter, but not the native Codex runtime:
    // the user's installed `codex` CLI is pinned through CODEX_PATH.
    executables: [],
    args: [],
    env: { INITIAL_AGENT_MODE: 'agent-full-access' },
    extraBinDirs: npmGlobalBinDirs,
    resolveCompanions: resolveCodexCompanions,
    companionEnv: codexCompanionEnv,
    missingCompanionsHint: codexMissingRuntimeHint,
    loginInstructions:
      'Sign in to Codex with `codex login` in a terminal, or set OPENAI_API_KEY and reopen the chat.',
    installHint:
      'Install the Codex CLI (`codex`) so it is on PATH, or set ' +
      `${CODEX_PATH_ENV_VAR} to the Codex executable. RocKIT includes the ACP adapter.`,
    manualApprovalPolicy: 'best-effort',
  },
  {
    id: 'claude',
    label: NATIVE_AGENT_PROVIDER_LABELS.claude,
    // Prefer RocKIT's bundled adapter; a local adapter installation remains
    // a fallback. The native Claude executable is never bundled: the user's
    // installed `claude` CLI is resolved and pinned through
    // CLAUDE_CODE_EXECUTABLE.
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
    resolveCompanions: resolveClaudeCompanions,
    companionEnv: claudeCompanionEnv,
    missingCompanionsHint: claudeMissingRuntimeHint,
    availabilityNote:
      'the unscoped claude-agent-acp package stopped at 0.100.3; installing the adapter from the @agentclientprotocol scope is recommended (the maintained release with the newer fixes). Stop keeps working in the old unscoped 0.100.3 through the session/cancel notification.',
    loginInstructions: 'Sign in to Claude with `claude login` in a terminal.',
    installHint:
      'Install Claude Code (2.1.328 or newer) so the `claude` CLI is on PATH, or set ' +
      `${CLAUDE_CODE_EXECUTABLE_ENV_VAR} to the Claude executable. RocKIT includes the ACP adapter.`,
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
      'For Gemini CLI, set GEMINI_API_KEY or use an enterprise account. Personal Google AI Free/Pro/Ultra accounts should use the Antigravity provider and sign in with `agy`.',
    installHint: 'Install an ACP-capable Gemini CLI: npm install -g @google/gemini-cli. For personal Google AI subscriptions, install Antigravity CLI instead.',
  },
  {
    id: 'antigravity',
    label: NATIVE_AGENT_PROVIDER_LABELS.antigravity,
    executables: ['agy'],
    args: ['acp'],
    extraBinDirs: (context) => [
      ...(context.platform === 'win32' && context.env.LOCALAPPDATA
        ? [path.join(context.env.LOCALAPPDATA, 'agy', 'bin')]
        : []),
      ...(context.platform === 'win32' ? [] : homeJoin(context.homeDir, '.local', 'bin')),
      ...commonBinDirs(context),
    ],
    autoApprovingModeValues: ['accept-edits', 'auto'],
    manualModeValues: ['default'],
    safeModeValues: ['plan'],
    loginInstructions:
      'Run `agy` in a terminal and sign in with your Google account, or run `agy acp --login`. An API key can be supplied through GEMINI_API_KEY.',
    installHint: 'Install Antigravity CLI from https://antigravity.google/docs/cli-getting-started, then run `agy` to sign in.',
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
    executables: ['dsh'],
    args: ['--profile', 'acp'],
    extraBinDirs: deepSeekBinDirs,
    resolveConfigured: resolveDeepSeekConfigured,
    loginInstructions:
      'Set DEEPSEEK_API_KEY (or configure the provider route used by your DSH ACP profile).',
    installHint: `Install the DeepSeek Harness desktop app or run npm install -g @deepseek-ai/dsh, or set ${DEEPSEEK_CHECKOUT_ENV_VAR} to a built source checkout (launch: pnpm dsh --profile acp).`,
    // The published 0.2.2-rc.5 ACP server passed session setup, prompts,
    // cancellation, RO-Crate MCP, and process cleanup in the live probe.
    // It emits whole committed assistant messages rather than incremental
    // text deltas. Embedded chat supports that ACP behavior, while making
    // the resulting output delay visible to the user.
    availabilityNote:
      'DSH currently sends completed assistant messages over ACP; text may appear only after each message finishes.',
  },
  {
    id: 'zcode',
    label: NATIVE_AGENT_PROVIDER_LABELS.zcode,
    executables: ['zcode-acp-server'],
    args: [],
    extraBinDirs: npmGlobalBinDirs,
    // The npm bridge is only half the launch: every turn runs through the
    // headless ZCode CLI the bridge spawns. The CLI resolves exactly like
    // the published bridge's own discovery (an explicit absolute ZCODE_BIN,
    // PATH where that rule is correct — never Linux's desktop-launcher
    // entry — then the official desktop-app bundle locations), and the
    // launch pins the resolved target through ZCODE_BIN.
    resolveCompanions: resolveZcodeCompanions,
    missingCompanionsHint: zcodeMissingRuntimeHint,
    companionEnv: (companions, context) => zcodeCompanionEnv(companions, context),
    // ZCode's mode ladder (plan | build | edit | guarded | yolo), read from
    // the official CLI's own permission checker (ZCode-4.0.0 .deb,
    // app-server 0.18.0): `guarded` and `yolo` allow work through the yolo
    // path ("Yolo mode bypasses permission prompts"), `edit` auto-allows
    // file-edit tools ("Edit mode allows file edit tools"), while `build`
    // asks before consequential tools (verified live in checkpoint 6: real
    // permission round trips). `plan` is read-only planning — more
    // restrictive than build — and stays untouched. The shared client
    // therefore treats guarded/edit like yolo and switches such a session
    // to the verified manual `build`, failing closed when the peer's
    // vocabulary offers no build. A session whose reported mode is blank,
    // missing, or outside the ladder (a custom ZCODE_ACP_MODE) is equally
    // unconfirmed: switched to `build` or refused, never prompted as-is.
    autoApprovingModeValues: ['guarded', 'edit'],
    manualModeValues: ['build'],
    safeModeValues: ['plan'],
    loginInstructions:
      'Sign in to the ZCode desktop app once so ~/.zcode/v2/config.json exists; the bridge reads its GLM credentials from there. Hosted credentials are required: the backend has no local model path a custom provider can fill.',
    installHint:
      'Install the ZCode ACP server and the ZCode desktop app: npm install -g zcode-acp-server, plus the app whose bundle carries the headless CLI the bridge spawns (Linux .deb: /opt/ZCode/resources/glm/zcode.cjs; also resolved through an absolute ZCODE_BIN, or PATH on Windows/macOS).',
    availabilityNote:
      'new chats start in the bridge\u2019s low-privilege build mode (tool calls ask for approval in the chat) unless your own ZCODE_ACP_MODE or bridge session config chooses otherwise; a session that still starts auto-approving (yolo, guarded, edit) is switched to the verified manual build mode for the RocKIT chat — or refused when its mode vocabulary offers no manual choice — a session already in the read-only plan mode is preserved, and turns need the ZCode desktop app\u2019s hosted GLM sign-in.',
    // #27724 checkpoint 6: enabled. The full live acceptance through the
    // real shared ACP client passed 12/12 three consecutive runs (streamed
    // turns; one early-stream and two mid-stream cancels with the model
    // connection aborted at the cancel and a fresh, residue-free next turn;
    // the RO-Crate MCP round trip with a real permission answer;
    // owned-process cleanup) against the published zcode-acp-server 0.96.3
    // and the official ZCode-4.0.0-linux-x64.deb CLI (app-server 0.18.0),
    // with a deterministic loopback model fixture standing in for the
    // hosted GLM credentials a probe must not use. Kept limits —
    // hosted-credential verification pending a real sign-in, and the
    // bridge's local-model provider-writer gap (testing-only) — are
    // documented in docs/acp-provider-probes-27724.md.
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
      'Install the Pi coding agent and an MCP-forwarding pi-acp build, or set ROCKIT_ACP_PI_ADAPTER to the entry point of that build. The stock npm pi-acp does not forward ACP session MCP servers.',
    availabilityNote:
      'availability is verified during detection: a bounded initialize probe (no model calls, prompts, or sessions) confirms the detected build advertises MCP server support on the wire, and the launch re-checks before chat starts; the stock pi-acp is refused.',
    // #27724 checkpoint 4: the stock npm pi-acp 0.0.35 accepts the ACP
    // mcpServers and never wires them to the model — the RO-Crate MCP
    // round trip cannot pass (the adapter README documents the same
    // limitation). Round 2 verified an independently maintained port of
    // upstream PR #164 (toonvd/pi-acp commit da62bb7) that mounts the
    // session/new MCP servers on the pi process through a bundled
    // extension bridge: 7/7 live checks against stock pi 1.7.0 (see
    // docs/acp-provider-probes-27724.md). Both PATH-detected and configured
    // builds require the wire advertisement (mcpCapabilities.http) before
    // any prompt; PATH-detected stock pi-acp stays disabled.
    acceptanceReady: false,
    configuredLaunchAccepted: true,
    blocker:
      'the stock pi-acp accepts MCP servers in ACP session setup but does not wire them to the Pi agent, so the RO-Crate MCP tool round trip cannot pass; an MCP-forwarding build can be installed on PATH or named with ROCKIT_ACP_PI_ADAPTER (verified: the pi-acp PR #164 port; see docs/acp-provider-probes-27724.md)',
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
 * True for Windows .cmd/.bat shim paths: Node refuses them on a direct
 * spawn (CVE-2024-27980), and the published ZCode bridge launches the
 * pinned non-JS ZCODE_BIN itself with no shell, so such a value can never
 * be the headless CLI the bridge needs.
 */
function isWindowsCmdShim(value: string, platform: NodeJS.Platform): boolean {
  return isWindowsPlatform(platform) && /\.(cmd|bat)$/i.test(value)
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
  extensions?: readonly string[],
): string | undefined {
  const exts = extensions ?? executableExtensions(context.platform)
  const uniqueDirs = [...new Set(dirs)].filter((dir) =>
    isAbsoluteForPlatform(dir, context.platform),
  )
  for (const dir of uniqueDirs) {
    for (const candidate of candidates) {
      for (const ext of exts) {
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
 * runtime companion — the by-name `requiredCompanions` plus anything the
 * descriptor's `resolveCompanions` hook resolves — to resolve as well:
 * however the entry point was found, an explicitly configured adapter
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
  // Runtime pieces the by-name search cannot find (the ZCode headless CLI)
  // resolve through the descriptor's own resolver, gated the same way.
  if (!missingCompanions && descriptor.resolveCompanions) {
    const custom = descriptor.resolveCompanions(context)
    if (custom) {
      Object.assign(companions, custom)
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
  const bundledEntryPoint = provider === 'claude'
    ? context.bundledClaudeAcpEntrypoint
    : provider === 'codex'
      ? context.bundledCodexAcpEntrypoint
      : undefined
  if (bundledEntryPoint && context.runtimeExecutable) {
    if (missingCompanions) {
      return undefined
    }
    const env: NodeJS.ProcessEnv = {
      ...(descriptor.env ?? {}),
      ...(companionEnv ?? {}),
      ...(context.electronRuntime ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    }
    return {
      provider,
      command: context.runtimeExecutable,
      args: [bundledEntryPoint],
      ...(Object.keys(env).length ? { env } : {}),
      label: provider === 'claude' ? 'Claude ACP adapter' : 'Codex ACP adapter',
      source: 'bundled',
      loginInstructions: descriptor.loginInstructions,
      installHint: descriptor.installHint,
      ...(descriptor.manualApprovalPolicy
        ? { manualApprovalPolicy: descriptor.manualApprovalPolicy }
        : {}),
      ...(descriptor.autoApprovingModeValues
        ? { autoApprovingModeValues: descriptor.autoApprovingModeValues }
        : {}),
      ...(descriptor.manualModeValues ? { manualModeValues: descriptor.manualModeValues } : {}),
      ...(descriptor.safeModeValues ? { safeModeValues: descriptor.safeModeValues } : {}),
      ...(descriptor.workspaceTrustHint
        ? { workspaceTrustHint: descriptor.workspaceTrustHint }
        : {}),
    }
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
    // A PATH-detected Pi adapter needs the same wire verification as an
    // explicitly configured one. The stock adapter accepts MCP settings but
    // does not forward them; the backend probes this flag before showing it.
    ...(provider === 'pi' ? { requireSessionMcpServers: true } : {}),
    ...(Object.keys(env).length ? { env } : {}),
    ...(descriptor.workspaceTrustHint
      ? { workspaceTrustHint: descriptor.workspaceTrustHint }
      : {}),
    ...(descriptor.autoApprovingModeValues
      ? { autoApprovingModeValues: descriptor.autoApprovingModeValues }
      : {}),
    ...(descriptor.manualModeValues ? { manualModeValues: descriptor.manualModeValues } : {}),
    ...(descriptor.safeModeValues ? { safeModeValues: descriptor.safeModeValues } : {}),
    ...(descriptor.manualApprovalPolicy
      ? { manualApprovalPolicy: descriptor.manualApprovalPolicy }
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
  if (descriptor.id === 'claude' && context.bundledClaudeAcpEntrypoint) {
    return true
  }
  if (descriptor.id === 'codex' && context.bundledCodexAcpEntrypoint) {
    return true
  }
  if (!descriptor.executables.length) {
    return false
  }
  return Boolean(
    findExecutableInDirs(context, descriptor.executables, acpSearchDirs(descriptor, context)),
  )
}

/**
 * The availability detail for an entry point whose runtime pieces did not
 * resolve. Falls back through the provider's own hint, the by-name
 * companion list, and a generic runtime sentence — never crashing on a
 * descriptor whose pieces resolve only through `resolveCompanions` (no
 * companion names, no custom hint): the availability scan must report a
 * missing runtime, not throw.
 */
export function missingCompanionRuntimeDetail(
  descriptor: AcpProviderDescriptor,
  context: AcpDetectionContext,
): string {
  const hint = descriptor.missingCompanionsHint?.(context)
  if (hint) {
    return hint
  }
  const names = descriptor.requiredCompanions?.join(', ')
  if (names) {
    return `install ${names} (${descriptor.installHint})`
  }
  return `its required runtime piece did not resolve (${descriptor.installHint})`
}

/** True when every runtime companion executable resolves. */
function companionsInstalled(
  descriptor: AcpProviderDescriptor,
  context: AcpDetectionContext,
): boolean {
  if (descriptor.resolveCompanions && !descriptor.resolveCompanions(context)) {
    return false
  }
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
          detail: `Entry point found, but its runtime is missing: ${missingCompanionRuntimeDetail(
            descriptor,
            context,
          )}`,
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
    const runtimeCli = launch.env?.[CLAUDE_CODE_EXECUTABLE_ENV_VAR] ??
      launch.env?.[CODEX_PATH_ENV_VAR]
    return {
      provider,
      label: descriptor.label,
      available: true,
      detail: [
        `Detected ${launch.source === 'bundled' ? 'bundled ' : launch.source === 'configured' ? 'configured ' : ''}entry point: ${
          launch.command
        }${launch.args.length ? ` ${launch.args.join(' ')}` : ''}${
          runtimeCli ? ` using ${runtimeCli}` : ''
        }`,
        // Providers with their own workspace-trust mechanism carry their
        // setup hint here: the crate stays untrusted until the user grants
        // it, and the hint says how.
        ...(descriptor.workspaceTrustHint ? [`Folder trust: ${descriptor.workspaceTrustHint}`] : []),
        ...(descriptor.availabilityNote && launch.source !== 'bundled' ? [descriptor.availabilityNote] : []),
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
    bundledClaudeAcpEntrypoint: bundledClaudeAcpEntrypoint(),
    bundledCodexAcpEntrypoint: bundledCodexAcpEntrypoint(),
    runtimeExecutable: process.execPath,
    electronRuntime: Boolean(process.versions.electron),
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
    isDirectory: (absolutePath: string): boolean => {
      try {
        return fs.statSync(absolutePath).isDirectory()
      } catch {
        return false
      }
    },
  }
}

/** Resolve the packaged script through Electron's ASAR-aware module loader. */
function bundledClaudeAcpEntrypoint(): string | undefined {
  try {
    const packagePath = require.resolve('@agentclientprotocol/claude-agent-acp/package.json')
    return resolveBundledClaudeAcpEntrypoint(packagePath)
  } catch {
    return undefined
  }
}

function bundledCodexAcpEntrypoint(): string | undefined {
  try {
    const packagePath = require.resolve('@agentclientprotocol/codex-acp/package.json')
    return resolveBundledCodexAcpEntrypoint(packagePath)
  } catch {
    return undefined
  }
}

function resolveBundledAcpEntrypoint(packagePath: string): string | undefined {
  const entryPoint = path.join(path.dirname(packagePath), 'dist', 'index.js')
  const unpacked = entryPoint.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2')
  // Electron can stat files through app.asar, but Node's ESM resolver may
  // fail to read dependencies there. Launch the physically unpacked script.
  return fs.statSync(unpacked, { throwIfNoEntry: false })?.isFile()
    ? unpacked
    : fs.statSync(entryPoint, { throwIfNoEntry: false })?.isFile()
      ? entryPoint
      : undefined
}

export function resolveBundledClaudeAcpEntrypoint(packagePath: string): string | undefined {
  return resolveBundledAcpEntrypoint(packagePath)
}

export function resolveBundledCodexAcpEntrypoint(packagePath: string): string | undefined {
  return resolveBundledAcpEntrypoint(packagePath)
}
