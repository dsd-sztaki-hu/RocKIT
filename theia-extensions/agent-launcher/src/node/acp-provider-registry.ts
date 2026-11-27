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
  /** Additional directories searched after PATH. */
  readonly extraBinDirs?: (context: AcpDetectionContext) => string[]
  /** Sign-in instructions surfaced on authentication failures. */
  readonly loginInstructions: string
  /** Install hint surfaced when the entry point is not detected. */
  readonly installHint: string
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
    ...(context.env.PATH ?? '').split(pathDelimiter(context.platform)).filter(Boolean),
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
    executables: ['claude-agent-acp'],
    args: [],
    extraBinDirs: npmGlobalBinDirs,
    loginInstructions: 'Sign in to Claude with `claude login` in a terminal.',
    installHint: 'Install the Claude ACP adapter: npm install -g claude-agent-acp',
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
    extraBinDirs: npmGlobalBinDirs,
    loginInstructions: 'Sign in to Gemini CLI with `gemini` in a terminal and finish the OAuth flow.',
    installHint: 'Install Gemini CLI: npm install -g @google/gemini-cli',
  },
  {
    id: 'qwen',
    label: NATIVE_AGENT_PROVIDER_LABELS.qwen,
    executables: ['qwen', 'qwen-code'],
    args: ['--acp'],
    extraBinDirs: npmGlobalBinDirs,
    loginInstructions: 'Configure Qwen Code credentials as described in its README.',
    installHint: 'Install Qwen Code: npm install -g @qwen-code/qwen-code',
  },
  {
    id: 'deepseek',
    label: NATIVE_AGENT_PROVIDER_LABELS.deepseek,
    executables: [],
    args: [],
    resolveConfigured: resolveDeepSeekConfigured,
    loginInstructions: 'Configure the DeepSeek API key in the harness checkout as described in its README.',
    installHint: `Set ${DEEPSEEK_CHECKOUT_ENV_VAR} to a DeepSeek Harness source checkout (launch: pnpm dsh --profile acp).`,
  },
  {
    id: 'zcode',
    label: NATIVE_AGENT_PROVIDER_LABELS.zcode,
    executables: ['zcode-acp-server'],
    args: [],
    extraBinDirs: npmGlobalBinDirs,
    loginInstructions: 'Configure ZCode credentials as described in the zcode-acp README.',
    installHint: 'Install the ZCode ACP server: npm install -g zcode-acp-server',
  },
  {
    id: 'pi',
    label: NATIVE_AGENT_PROVIDER_LABELS.pi,
    executables: ['pi-acp'],
    args: [],
    extraBinDirs: npmGlobalBinDirs,
    loginInstructions: 'Configure Pi Coding Agent credentials as described in the pi-acp README.',
    installHint: 'Install the Pi ACP adapter: npm install -g pi-acp',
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
  const pathValue = context.env.PATH ?? ''
  const dirs = [
    ...pathValue.split(pathDelimiter(context.platform)).filter(Boolean),
    ...(descriptor.extraBinDirs?.(context) ?? []),
    ...commonBinDirs(context),
  ]
  return [...new Set(dirs)].filter((dir) => isAbsoluteForPlatform(dir, context.platform))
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
 * absolute path (Windows shims and spaced paths included) and keeps the
 * executable path separate from the fixed arguments.
 */
export function detectAcpProviderLaunch(
  provider: NativeAgentProvider,
  context: AcpDetectionContext,
): DetectedAcpProviderLaunch | undefined {
  const descriptor = getAcpProviderDescriptor(provider)
  const configured = descriptor.resolveConfigured?.(context)
  if (configured) {
    return configured
  }
  if (!descriptor.executables.length) {
    return undefined
  }
  const command = findExecutableInDirs(
    context,
    descriptor.executables,
    acpSearchDirs(descriptor, context),
  )
  if (!command) {
    return undefined
  }
  return {
    provider,
    command,
    args: [...descriptor.args],
    label: `${descriptor.label} ACP entry point`,
    source: 'path',
    loginInstructions: descriptor.loginInstructions,
    installHint: descriptor.installHint,
  }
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
    const launch = detectAcpProviderLaunch(provider, context)
    const descriptor = getAcpProviderDescriptor(provider)
    return {
      provider,
      label: descriptor.label,
      available: Boolean(launch),
      detail: launch
        ? `Detected ${launch.source === 'configured' ? 'configured ' : ''}entry point: ${launch.command}${
            launch.args.length ? ` ${launch.args.join(' ')}` : ''
          }`
        : descriptor.installHint,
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
        fs.accessSync(absolutePath, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK)
        return true
      } catch {
        return false
      }
    },
  }
}
