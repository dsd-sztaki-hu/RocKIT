// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { EventEmitter } from 'events'
import { ChildProcessWithoutNullStreams, spawn, execFileSync } from 'child_process'
import * as fs from 'fs'

export interface JsonRpcMessage {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: unknown
  result?: unknown
  error?: unknown
}

/** A JSON-RPC error response from the peer (the process itself is healthy). */
export class JsonRpcResponseError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message)
  }
}

export interface JsonRpcRequestOptions {
  /** Rejects the request when the peer does not answer within this bound. */
  timeoutMs?: number
}

/** Bounded hard-kill for the synchronous Windows tree-kill path. */
const WINDOWS_TREE_KILL_TIMEOUT_MS = 5000

/**
 * Live transports. A process `exit` hook drains this set with synchronous
 * kills: Theia's `onStop` runs synchronously and unref'd timers cannot keep
 * the event loop alive, so this hook is the guaranteed bound that owned agent
 * process trees never outlive the backend at actual application exit.
 */
const liveProcesses = new Set<JsonRpcChildProcess>()
let exitHookRegistered = false

/**
 * Detached descendants captured at graceful close, retained until verified
 * gone. The close-time follow-up kill is an unref'd timer, which cannot run
 * once the backend exits — so a chat closed right before app shutdown would
 * leak exactly the helpers whose root already exited (they are reparented
 * once the root dies, so no later tree walk can find them either) and the
 * root itself whenever it traps SIGTERM and survives the close-time group
 * signal. Both the root and the captured descendants are therefore retained
 * here by identity; the exit hook sweeps this registry with identity-checked
 * kills, closing both gaps.
 *
 * Every entry is identity-paired to its owner's OS exit semantics: the
 * moment the transport's child `exit` event fires, the entry is released
 * and can never be signaled again (the pid may be recycled from then on).
 * While an entry is retained, its pid is still held by the live or not yet
 * reaped child, so a recycled pid is never signaled:
 *
 * - Linux: escaped descendants carry the `/proc/<pid>/stat` start time and
 *   are re-verified against it before every signal; a reused pid with a
 *   new start time is skipped.
 * - Other POSIX platforms (no `/proc`): only the root is retained, and only
 *   while its child exit event has not fired. This is the documented
 *   unverified limit of the platform fallback: liveness is paired to the
 *   child exit event rather than kernel identity, so a signal racing the
 *   event's delivery could observe a just-reaped pid. The pid is not
 *   reusable before the reap, which keeps the window closed in practice.
 */
interface RetainedOwnedProcess {
  readonly ref: OwnedProcessRef
  /** Set once the owning transport observed the process exit event. */
  released: boolean
}

const retainedOwnedProcesses = new Set<RetainedOwnedProcess>()

/** Retains one owned process identity for the exit sweep. */
function retainOwnedProcess(ref: OwnedProcessRef): RetainedOwnedProcess {
  const entry = { ref, released: false }
  retainedOwnedProcesses.add(entry)
  return entry
}

/**
 * Identity-safe removal as the owner's exit event fires: the entry is
 * dropped and marked released, so no later sweep or follow-up can signal a
 * pid the OS may have recycled.
 */
function releaseOwnedProcess(entry: RetainedOwnedProcess | undefined): void {
  if (!entry) {
    return
  }
  entry.released = true
  retainedOwnedProcesses.delete(entry)
}

/** Removes registry entries that are released or verified gone. */
function pruneGoneOwnedProcesses(): void {
  for (const entry of [...retainedOwnedProcesses]) {
    if (entry.released || !isSameOwnedProcess(entry.ref)) {
      retainedOwnedProcesses.delete(entry)
    }
  }
}

/** Identity-checked kill of every still-retained owned process. */
function killRetainedOwnedProcesses(signal: NodeJS.Signals): void {
  for (const entry of [...retainedOwnedProcesses]) {
    killOwnedProcess(entry, signal)
  }
}

/**
 * Synchronously kills every live agent transport. Invoked on process exit.
 */
export function killAllJsonRpcProcessesForExit(): void {
  for (const rpc of [...liveProcesses]) {
    try {
      rpc.killTreeSync()
    } catch {}
  }
  // Also the owned processes of chats closed before shutdown: their
  // transport already left `liveProcesses`, and their root may have exited
  // already or trap SIGTERM. Only the retained identities can still reach
  // them — entries released by a child exit event (whose pid may have been
  // recycled) are never signaled.
  killRetainedOwnedProcesses('SIGKILL')
  pruneGoneOwnedProcesses()
}

function registerExitHook(): void {
  if (exitHookRegistered || typeof process.on !== 'function') {
    return
  }
  exitHookRegistered = true
  process.on('exit', killAllJsonRpcProcessesForExit)
}

/**
 * Wraps one argument of a `cmd.exe /d /s /c` command line. Launch paths and
 * arguments never carry embedded quotes, so plain quoting is sufficient.
 */
function quoteWindowsArgument(value: string): string {
  if (!/[\s"]/.test(value)) {
    return value
  }
  return `"${value.replace(/"/g, '""')}"`
}

/**
 * Collects every descendant of a process on Linux by walking /proc. Some
 * agents daemonize helper processes into their own process groups (OpenCode
 * starts a private server this way), so a process-group signal alone cannot
 * reach them. Returns an empty list where /proc is unavailable.
 */
export function collectDescendantPids(rootPid: number, readdir: (dir: string) => string[] = fs.readdirSync, readFile: (file: string) => string = (file) => fs.readFileSync(file, 'utf8')): number[] {
  let pids: number[]
  try {
    pids = readdir('/proc').filter((name) => /^\d+$/.test(name)).map(Number)
  } catch {
    return []
  }
  const childrenOf = new Map<number, number[]>()
  for (const pid of pids) {
    try {
      const stat = readFile(`/proc/${pid}/stat`)
      // The comm field may contain spaces and parentheses; parse after the
      // last ')' so executable names cannot shift the fields.
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      const ppid = Number(fields[1])
      if (Number.isInteger(ppid) && ppid > 0) {
        const list = childrenOf.get(ppid)
        if (list) {
          list.push(pid)
        } else {
          childrenOf.set(ppid, [pid])
        }
      }
    } catch {}
  }
  const descendants: number[] = []
  const walk = (pid: number): void => {
    for (const child of childrenOf.get(pid) ?? []) {
      descendants.push(child)
      walk(child)
    }
  }
  walk(rootPid)
  return descendants
}

/**
 * A process we own, identified well enough to detect PID reuse before a
 * delayed signal. `startTime` is the Linux `/proc/<pid>/stat` start time in
 * clock ticks; a later read of the same pid with a different start time is a
 * different process and is never signaled.
 */
export interface OwnedProcessRef {
  readonly pid: number
  readonly startTime?: number
}

/**
 * Reads the kernel start time of a pid from `/proc/<pid>/stat` (field 22).
 * Returns undefined where /proc is unavailable (non-Linux) or the process
 * is already gone.
 */
export function readProcessStartTime(
  pid: number,
  readFile: (file: string) => string = (file) => fs.readFileSync(file, 'utf8'),
): number | undefined {
  try {
    const stat = readFile(`/proc/${pid}/stat`)
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    const startTime = Number(fields[19])
    return Number.isFinite(startTime) ? startTime : undefined
  } catch {
    return undefined
  }
}

/**
 * Captures the identity of a live owned process for later signaling.
 * Returns undefined when the process is already dead, so a delayed kill can
 * never hit whatever reuses its pid.
 */
export function trackOwnedProcess(pid: number): OwnedProcessRef | undefined {
  try {
    process.kill(pid, 0)
  } catch {
    return undefined
  }
  const startTime = readProcessStartTime(pid)
  return startTime === undefined ? { pid } : { pid, startTime }
}

/**
 * True when the pid still names the captured process instance. Without a
 * start time (non-Linux) the pid is assumed unchanged — that best-effort
 * guarantee is only sound because identity-less refs are never kept past
 * their owner's child exit event (see {@link RetainedOwnedProcess}); a pid
 * cannot be recycled while its (possibly zombie) child is unreaped, and the
 * exit event fires at the reap.
 */
export function isSameOwnedProcess(
  ref: OwnedProcessRef,
  readFile: (file: string) => string = (file) => fs.readFileSync(file, 'utf8'),
): boolean {
  if (ref.startTime === undefined) {
    return true
  }
  return readProcessStartTime(ref.pid, readFile) === ref.startTime
}

/**
 * Signals a process and every descendant that escaped its process group.
 * Best effort: a process that exits between enumeration and the signal is
 * skipped.
 */
function signalProcessTree(pid: number, signal: NodeJS.Signals): void {
  for (const descendant of collectDescendantPids(pid)) {
    try {
      process.kill(descendant, signal)
    } catch {}
  }
  try {
    process.kill(-pid, signal)
  } catch {
    try {
      process.kill(pid, signal)
    } catch {}
  }
}

/** Signals a captured process only when its identity still verifies. */
function killOwnedProcess(entry: RetainedOwnedProcess | undefined, signal: NodeJS.Signals): void {
  if (!entry || entry.released || !isSameOwnedProcess(entry.ref)) {
    return
  }
  try {
    process.kill(entry.ref.pid, signal)
  } catch {}
}

/** Number of retained owned processes (test seam for the cleanup bounds). */
export function retainedOwnedProcessCount(): number {
  return retainedOwnedProcesses.size
}

export interface JsonRpcLaunch {
  command: string
  args: string[]
  windowsVerbatimArguments?: boolean
}

/**
 * Resolves the real spawn invocation for a launch command. Node refuses to
 * spawn `.cmd`/`.bat` shims directly (CVE-2024-27980), so they are routed
 * through `cmd.exe /d /s /c` with explicit quoting: with `/s`, cmd strips the
 * outer quotes and runs the line verbatim, which keeps spaces in the
 * installation path and in arguments intact.
 */
export function resolveJsonRpcLaunch(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): JsonRpcLaunch {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    const line = [command, ...args].map(quoteWindowsArgument).join(' ')
    return {
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', `"${line}"`],
      windowsVerbatimArguments: true,
    }
  }
  return { command, args }
}

export class JsonRpcChildProcess extends EventEmitter {
  protected child: ChildProcessWithoutNullStreams
  protected nextId = 1
  protected stdoutBuffer = ''
  protected disposed = false
  /**
   * True once the child `exit` event fired. From that moment the pid may be
   * recycled by the OS, so no pid- or group-based signal is ever sent to it
   * again and any retained reference is released (see
   * {@link RetainedOwnedProcess}).
   */
  protected childExited = false
  /** The retained root entry released when the child exit event fires. */
  protected retainedRootEntry: RetainedOwnedProcess | undefined
  protected pending = new Map<
    string | number,
    { resolve: (value: unknown) => void; reject: (reason: Error) => void }
  >()

  constructor(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
    super()
    registerExitHook()
    const launch = resolveJsonRpcLaunch(command, args)
    this.child = spawn(launch.command, launch.args, {
      cwd,
      detached: process.platform !== 'win32',
      env,
      shell: false,
      stdio: 'pipe',
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      // Agent processes and their children must stay invisible on Windows.
      windowsHide: true,
    })
    liveProcesses.add(this)
    this.child.stdout.on('data', (chunk: Buffer) => this.handleStdout(chunk))
    this.child.stderr.on('data', (chunk: Buffer) => this.emit('stderr', chunk.toString()))
    // Writes after an agent's death surface here; they must not crash the
    // backend (for example declining a permission on a dead peer).
    this.child.stdin.on('error', () => undefined)
    this.child.on('error', (error) => this.emit('error', error))
    this.child.on('exit', (code, signal) => {
      // Pair OS exit semantics to identity-safe removal FIRST: once this
      // event fires the pid can be recycled, so the retained root entry is
      // released and no signal path may reach the pid or its group again.
      this.childExited = true
      releaseOwnedProcess(this.retainedRootEntry)
      this.retainedRootEntry = undefined
      liveProcesses.delete(this)
      const error = new Error(`JSON-RPC process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`)
      for (const request of this.pending.values()) {
        request.reject(error)
      }
      this.pending.clear()
      this.emit('exit', { code, signal })
    })
  }

  request(method: string, params?: unknown, options?: JsonRpcRequestOptions): Promise<unknown> {
    const id = this.nextId++
    const message: JsonRpcMessage = { jsonrpc: '2.0', id, method }
    if (params !== undefined) {
      message.params = params
    }
    const promise = new Promise<unknown>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const clearTimer = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer)
        }
      }
      if (options?.timeoutMs && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          if (this.pending.delete(id)) {
            reject(new Error(`The agent did not answer ${method} within ${options.timeoutMs}ms.`))
          }
        }, options.timeoutMs)
        if (typeof timer.unref === 'function') {
          timer.unref()
        }
      }
      this.pending.set(id, {
        resolve: (value) => {
          clearTimer()
          resolve(value)
        },
        reject: (reason) => {
          clearTimer()
          reject(reason)
        },
      })
    })
    this.write(message)
    return promise
  }

  notify(method: string, params?: unknown): void {
    const message: JsonRpcMessage = { jsonrpc: '2.0', method }
    if (params !== undefined) {
      message.params = params
    }
    this.write(message)
  }

  respond(id: string | number | null, result: unknown): void {
    this.write({ jsonrpc: '2.0', id, result })
  }

  respondError(id: string | number | null, code: number, message: string): void {
    this.write({ jsonrpc: '2.0', id, error: { code, message } })
  }

  /**
   * Graceful teardown for chat close: SIGTERM to the process tree (group
   * signal plus every descendant that daemonized out of the group), then a
   * bounded follow-up SIGKILL after 2s. The follow-up re-signals the tree
   * only while the root still lives (its exit event has not fired) and
   * otherwise kills only descendants whose captured start time still
   * matches, so a reused pid is never signaled.
   *
   * The root and the captured descendants are retained by identity in the
   * exit-sweep registry until a sweep observes them gone: the follow-up is
   * an unref'd timer that cannot run once the backend exits, so a root that
   * traps SIGTERM (surviving the close-time signal) must stay reachable for
   * the process-exit hook, which kills it by identity.
   *
   * Platform limits (best effort by design):
   * - Linux: descendants are enumerated from `/proc` parent chains, so
   *   daemonized helpers are reached even in new process groups.
   * - macOS: `/proc` does not exist; only the process group is signaled. A
   *   helper that left the group and whose parent already exited cannot be
   *   reached by RocKIT (no identity could be captured without /proc), but
   *   the retained root is still killed by the exit sweep — and only while
   *   its child exit event has not fired, so a recycled root pid or group
   *   is never signaled.
   * - Windows: `taskkill /T` walks the process tree by parentage and forces
   *   termination, so a trapping root cannot survive it; a detached process
   *   whose parent already exited is not reachable.
   * - A descendant spawned after the SIGTERM snapshot can survive this path;
   *   the retained identities are re-killed by the process-exit sweep, and
   *   the synchronous shutdown kill (`killTreeSync`) is the harder bound.
   * - An already-exited root is never signaled or retained again: its pid
   *   may have been recycled, so disposal of a dead chat does nothing by
   *   pid.
   * - A force-quit of the RocKIT backend itself (SIGKILL) runs no user-space
   *   cleanup at all, so owned agent processes outlive it — identical to any
   *   other child process.
   */
  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true
    const error = new Error('JSON-RPC process disposed')
    for (const request of this.pending.values()) {
      request.reject(error)
    }
    this.pending.clear()
    liveProcesses.delete(this)
    const pid = this.child.pid
    if (process.platform === 'win32' && pid && !this.childExited) {
      const taskkill = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        // The kill helper itself must not flash a console window either.
        windowsHide: true,
      })
      taskkill.on('error', () => {
        if (!this.childExited) {
          this.child.kill()
        }
      })
      return
    }
    if (pid && !this.childExited) {
      // Snapshot identities while the tree is alive: the root, and every
      // descendant that daemonized out of the process group (which a group
      // signal can never reach). Both stay retained in the exit-sweep
      // registry — the root until its exit event releases it, the captured
      // descendants until a sweep observes them gone.
      const rootRef = trackOwnedProcess(pid)
      const escapedRefs = collectDescendantPids(pid)
        .map((descendant) => trackOwnedProcess(descendant))
        .filter((ref) => ref !== undefined)
      this.retainedRootEntry = rootRef ? retainOwnedProcess(rootRef) : undefined
      const escapedEntries = escapedRefs.map((ref) => retainOwnedProcess(ref))
      signalProcessTree(pid, 'SIGTERM')
      setTimeout(() => {
        // Bound the graceful close: re-reach the whole tree only while the
        // root still lives (its exit event has not fired — on any platform
        // that is the recycle guard, on Linux the start-time identity check
        // guards it twice), then identity-verified kills for the captured
        // daemons.
        if (rootRef && !this.childExited && isSameOwnedProcess(rootRef)) {
          signalProcessTree(pid, 'SIGKILL')
        }
        for (const entry of escapedEntries) {
          killOwnedProcess(entry, 'SIGKILL')
        }
        // Retain only what is still verifiably alive; the exit sweep covers
        // a survivor (for example one that had not died yet when checked).
        pruneGoneOwnedProcesses()
      }, 2000).unref()
      return
    }
    // The root already exited: its pid may have been recycled, so nothing
    // is signaled or retained by pid anymore.
  }

  /**
   * Synchronous hard kill of the whole process tree. Safe to call from a
   * process `exit` handler: it relies only on synchronous system calls and is
   * bounded on every platform. An already-exited root is never signaled: its
   * pid (and group) may have been recycled.
   */
  killTreeSync(): void {
    this.disposed = true
    const error = new Error('JSON-RPC process disposed')
    for (const request of this.pending.values()) {
      request.reject(error)
    }
    this.pending.clear()
    liveProcesses.delete(this)
    const pid = this.child.pid
    if (this.childExited) {
      // The root already exited: its pid (and group) may have been
      // recycled, so no pid-based signal is ever sent to it again.
      return
    }
    if (process.platform === 'win32' && pid) {
      try {
        execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: WINDOWS_TREE_KILL_TIMEOUT_MS,
        })
      } catch {
        // The tree kill helper failed; the still-live root gets a direct
        // kill instead (safe: it has not exited, so the pid is its own).
        try {
          this.child.kill('SIGKILL')
        } catch {}
      }
      return
    }
    if (pid) {
      // Descendants that daemonized out of the process group are enumerated
      // and killed synchronously; nothing owned survives this call. The
      // root is still alive here, so the enumeration is complete and no pid
      // can have been reused.
      signalProcessTree(pid, 'SIGKILL')
    }
  }

  protected write(message: JsonRpcMessage): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  protected handleStdout(chunk: Buffer): void {
    this.stdoutBuffer += chunk.toString('utf8')
    while (true) {
      const lineEnd = this.stdoutBuffer.indexOf('\n')
      if (lineEnd < 0) {
        return
      }
      const line = this.stdoutBuffer.slice(0, lineEnd).replace(/\r$/, '')
      this.stdoutBuffer = this.stdoutBuffer.slice(lineEnd + 1)
      if (!line.trim()) {
        continue
      }
      const trimmed = line.trim()
      if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
        this.emit('stderr', trimmed)
        continue
      }
      try {
        this.handleMessage(JSON.parse(trimmed) as JsonRpcMessage)
      } catch (error) {
        this.emit('stderr', trimmed)
      }
    }
  }

  protected handleMessage(message: JsonRpcMessage): void {
    if (
      message.id !== undefined &&
      message.id !== null &&
      (message.result !== undefined || message.error !== undefined)
    ) {
      const request = this.pending.get(message.id)
      if (request) {
        this.pending.delete(message.id)
        if (message.error !== undefined) {
          const error = message.error as { code?: number; message?: string; data?: unknown }
          request.reject(
            new JsonRpcResponseError(
              typeof error.code === 'number' ? error.code : -32000,
              typeof error.message === 'string' && error.message
                ? error.message
                : JSON.stringify(message.error),
              error.data,
            ),
          )
        } else {
          request.resolve(message.result)
        }
      }
      return
    }
    this.emit('message', message)
  }
}
