// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { EventEmitter } from 'events'
import { ChildProcessWithoutNullStreams, spawn, execFileSync } from 'child_process'
import { StringDecoder } from 'node:string_decoder'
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
 * Every entry carries a kernel identity: on Linux the `/proc/<pid>/stat`
 * start time, re-verified before every signal. Identity-less roots are
 * never retained — without /proc there is nothing a delayed signal could
 * verify, and the child `exit` event alone cannot make it safe (libuv may
 * deliver that event after other pending events reorder), so non-Linux
 * POSIX closes use a bounded synchronous group kill instead (see
 * {@link killOwnedProcessGroupSync}) and nothing enters this registry.
 *
 * While an entry is retained, its pid is still held by the live or not yet
 * reaped child, so a recycled pid is never signaled: the moment the
 * transport's child `exit` event fires, the entry is released and can never
 * be signaled again (the pid may be recycled from then on), and on Linux a
 * reused pid with a new start time is skipped even before that.
 */
interface RetainedOwnedProcess {
  readonly ref: OwnedProcessRef
  /** Set once the owning transport observed the process exit event. */
  released: boolean
}

const retainedOwnedProcesses = new Set<RetainedOwnedProcess>()

/** Retains one owned process identity for the exit sweep. */
function retainOwnedProcess(ref: OwnedProcessRef): RetainedOwnedProcess | undefined {
  if (ref.startTime === undefined) {
    // Identity-less refs are never retained: without a kernel start time
    // (non-Linux, no /proc) a later sweep could only trust the child exit
    // event, and libuv may deliver that event after other pending events
    // reorder — so a retained-but-unchecked root must not exist at all.
    // Non-Linux closes use the bounded synchronous group kill instead (see
    // {@link killOwnedProcessGroupSync}).
    return undefined
  }
  // One entry per live identity: the periodic watch, the pre-close
  // capture, and dispose's fresh walk can all observe the same helper,
  // and duplicate entries would inflate the retained count (and the exit
  // sweep's work) without adding reach. The same pid with a DIFFERENT
  // start time is a different process instance and keeps its own entry
  // until a prune verifies it gone.
  for (const entry of retainedOwnedProcesses) {
    if (!entry.released && entry.ref.pid === ref.pid && entry.ref.startTime === ref.startTime) {
      return entry
    }
  }
  const entry = { ref, released: false }
  retainedOwnedProcesses.add(entry)
  // Every retained identity keeps the lazy prune sweep alive, so its death
  // is observed and the entry removed even when no transport lifecycle
  // event fires afterwards.
  ensureRetainedPruneSweep()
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
 * guarantee is only sound because identity-less refs are never retained in
 * the delayed-signal registry at all (see {@link RetainedOwnedProcess});
 * non-Linux closes signal the group synchronously while the root is known
 * live, and a pid cannot be recycled while its (possibly zombie) child is
 * unreaped.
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
 * True when a captured root identity can be verified before a delayed
 * signal (a Linux `/proc` start time exists). Identity-less roots — non-Linux
 * POSIX, where no kernel identity is available — must never enter the
 * delayed/retained signaling paths; their closes use the bounded
 * synchronous group kill instead.
 */
export function hasVerifiableProcessIdentity(ref: OwnedProcessRef | undefined): boolean {
  return ref !== undefined && ref.startTime !== undefined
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

/** How long the synchronous group kill waits before its kill signal. */
const SYNC_GROUP_KILL_GRACE_MS = 250
/** Liveness check interval inside that grace period. */
const SYNC_GROUP_KILL_STEP_MS = 10

/**
 * How often a live transport re-captures its owned descendants by /proc
 * parentage (see {@link JsonRpcChildProcess.captureOwnedDescendants}). A
 * helper the agent daemonizes during a turn — and whose root then crashes
 * unannounced — can only be reached after the crash through an identity
 * captured while the root was still walkable, so the capture cannot wait
 * for a protocol close that a crash never performs.
 */
const DESCENDANT_WATCH_INTERVAL_MS = 500

/**
 * How long after a root's exit (or a dead-root dispose) the delayed prune
 * of verified-gone retained identities waits: bounded to cover the close
 * follow-up window, unref'd so it never holds the event loop open.
 */
const RETAINED_PRUNE_DELAY_MS = 2000

/**
 * How often the lazy prune sweep re-checks the retained-identity registry
 * while it is non-empty. The sweep removes entries whose process is
 * verified gone; a live daemon keeps its identity so the exit sweep can
 * still reach it. It clears itself once the registry is empty, so an idle
 * backend runs no timers at all.
 */
const RETAINED_PRUNE_SWEEP_INTERVAL_MS = 2000

let retainedPruneSweepTimer: NodeJS.Timeout | undefined

/**
 * Ensures the lazy prune sweep runs while retained identities exist. A
 * one-shot prune races the kernel: a helper killed by the close follow-up
 * is not reaped the instant the signal is sent, so a prune that runs only
 * at fixed moments can keep missing a freshly killed entry — and repeated
 * closes would grow the registry without bound. The sweep re-checks until
 * the registry is empty, so every dead identity is removed within one
 * interval of its death, and no live entry is ever removed (only
 * verified-gone ones are, by start-time identity).
 */
function ensureRetainedPruneSweep(): void {
  if (retainedPruneSweepTimer !== undefined || typeof setInterval !== 'function') {
    return
  }
  retainedPruneSweepTimer = setInterval(() => {
    if (retainedOwnedProcesses.size === 0) {
      clearInterval(retainedPruneSweepTimer)
      retainedPruneSweepTimer = undefined
      return
    }
    pruneGoneOwnedProcesses()
  }, RETAINED_PRUNE_SWEEP_INTERVAL_MS)
  if (typeof retainedPruneSweepTimer.unref === 'function') {
    retainedPruneSweepTimer.unref()
  }
}

/**
 * Schedules one unref'd delayed prune of the retained-identity registry:
 * an early pass right after the close follow-up window, with the lazy
 * sweep (see {@link ensureRetainedPruneSweep}) as the eventual bound.
 */
function scheduleRetainedPrune(): void {
  const timer = setTimeout(() => pruneGoneOwnedProcesses(), RETAINED_PRUNE_DELAY_MS)
  if (typeof timer.unref === 'function') {
    timer.unref()
  }
}

/** A truly synchronous sleep, usable from process `exit` handlers. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export interface SyncGroupKillOptions {
  /** Signal sent first while the group is alive. Defaults to SIGTERM. */
  readonly termSignal?: NodeJS.Signals
  /** Signal sent when the group outlives the grace period. Defaults to SIGKILL. */
  readonly killSignal?: NodeJS.Signals
  /** How long to wait for the group to die before the kill signal. */
  readonly graceMs?: number
  /** Liveness check interval inside the grace period. */
  readonly stepMs?: number
  /** Test seam: true while the process group still has members. */
  readonly groupAlive?: (pid: number) => boolean
  /** Test seam: sends one signal. */
  readonly sendSignal?: (target: number, signal: NodeJS.Signals) => void
  /** Test seam: synchronous sleep between liveness checks. */
  readonly delay?: (ms: number) => void
}

/**
 * Bounded synchronous kill of a still-owned process group — the non-Linux
 * POSIX close/shutdown path (macOS and the other Unixes without /proc).
 *
 * The caller may only invoke this while the root is known live (its child
 * `exit` event has not fired), so the root pid — which is also the group
 * id — cannot have been recycled yet: every signal lands on the group
 * RocKIT spawned, never on a reused one, and no delayed signal is ever
 * sent after the call returns. Within the synchronous grace loop the event
 * loop is blocked, so the child's exit event cannot fire mid-loop either;
 * a root that dies stays an unreaped (pid-preserving) zombie until libuv
 * reaps it after the call.
 *
 * The kill is bounded twice: the grace period is short and the loop checks
 * liveness between steps, so a healthy group exits on the first signal and
 * a stubborn one (trapping SIGTERM) receives the kill signal at most once.
 */
export function killOwnedProcessGroupSync(pid: number, options: SyncGroupKillOptions = {}): void {
  const termSignal = options.termSignal ?? 'SIGTERM'
  const killSignal = options.killSignal ?? 'SIGKILL'
  const graceMs = options.graceMs ?? SYNC_GROUP_KILL_GRACE_MS
  const stepMs = options.stepMs ?? SYNC_GROUP_KILL_STEP_MS
  const groupAlive =
    options.groupAlive ??
    ((candidate: number): boolean => {
      try {
        process.kill(-candidate, 0)
        return true
      } catch {
        return false
      }
    })
  const sendSignal =
    options.sendSignal ??
    ((target: number, signal: NodeJS.Signals): void => {
      process.kill(target, signal)
    })
  const delay = options.delay ?? sleepSync
  const signalGroup = (signal: NodeJS.Signals): void => {
    try {
      sendSignal(-pid, signal)
    } catch {
      // No such group (for example the sole member just died): fall back
      // to the root pid itself, which the caller guarantees is owned.
      try {
        sendSignal(pid, signal)
      } catch {}
    }
  }
  if (!groupAlive(pid)) {
    // The group is already gone; the root may linger ungrouped, so it gets
    // one best-effort signal and nothing else.
    try {
      sendSignal(pid, termSignal)
    } catch {}
    return
  }
  signalGroup(termSignal)
  const deadline = Date.now() + graceMs
  while (groupAlive(pid) && Date.now() < deadline) {
    delay(stepMs)
  }
  if (groupAlive(pid)) {
    signalGroup(killSignal)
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
  /**
   * Incremental UTF-8 decoder for stdout: a multibyte character split
   * across two stdout chunk boundaries must be reassembled before
   * decoding, which per-chunk `Buffer.toString('utf8')` cannot do — it
   * would corrupt the partial sequence into replacement characters and
   * silently mangle the message text. The decoder buffers the incomplete
   * trailing sequence and completes it with the next chunk; framing
   * (newline-delimited JSON) and every size bound stay unchanged.
   */
  protected readonly stdoutDecoder = new StringDecoder('utf8')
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
  /**
   * Descendants captured before a protocol-driven close may let the root
   * exit on its own (the adapter's `session/close` handshake). A provider
   * that exits on the close request takes its /proc parentage with it — a
   * helper it daemonized into its own process group is reparented, so no
   * later tree walk from the root can find it — but the captured identity
   * still can. Retained here (and in the exit-sweep registry) so every
   * later dispose or synchronous kill reaches the helper safely by
   * identity, never through a possibly recycled pid.
   */
  protected capturedDescendantEntries: RetainedOwnedProcess[] = []
  /**
   * Periodic re-capture of the owned descendants while the root is alive
   * (see {@link captureOwnedDescendants}). A helper daemonized during a
   * turn whose root then crashes unannounced is reparented by the crash:
   * no later /proc walk can find it, so the periodic capture — by
   * parentage, from this transport's own root, into start-time-verified
   * identities — is the only way its identity is ever recorded for the
   * close/shutdown/exit-sweep kills. Unref'd and cleared on dispose and on
   * the child exit event, so it never outlives the transport or holds the
   * event loop open.
   */
  protected descendantWatchTimer: NodeJS.Timeout | undefined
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
    this.startDescendantWatch()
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
      this.stopDescendantWatch()
      releaseOwnedProcess(this.retainedRootEntry)
      this.retainedRootEntry = undefined
      liveProcesses.delete(this)
      const error = new Error(`JSON-RPC process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`)
      for (const request of this.pending.values()) {
        request.reject(error)
      }
      this.pending.clear()
      this.emit('exit', { code, signal })
      if (this.capturedDescendantEntries.length > 0) {
        // The root is gone but captured helpers may outlive it: prune the
        // identities that already died (a helper that exits with its root)
        // now, and once more after the close follow-up window, so repeated
        // self-exiting closes do not grow the retained registry. Live
        // helpers keep their identities for the exit sweep.
        pruneGoneOwnedProcesses()
        scheduleRetainedPrune()
      }
    })
  }

  /**
   * Starts the periodic owned-descendant re-capture (see
   * {@link descendantWatchTimer}). The walk is by parentage from this
   * transport's own root pid only, so a pid RocKIT never spawned can never
   * be captured or signaled, and only start-time-verifiable identities are
   * retained — a reused pid is skipped even before the child exit event
   * fires.
   */
  protected startDescendantWatch(): void {
    if (typeof setInterval !== 'function') {
      return
    }
    this.descendantWatchTimer = setInterval(() => {
      if (this.disposed || this.childExited) {
        this.stopDescendantWatch()
        return
      }
      this.captureOwnedDescendants()
    }, DESCENDANT_WATCH_INTERVAL_MS)
    if (typeof this.descendantWatchTimer.unref === 'function') {
      this.descendantWatchTimer.unref()
    }
  }

  protected stopDescendantWatch(): void {
    if (this.descendantWatchTimer !== undefined) {
      clearInterval(this.descendantWatchTimer)
      this.descendantWatchTimer = undefined
    }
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
   * Graceful teardown for chat close. Platform paths, with their precise
   * limits:
   *
   * - Linux: SIGTERM to the tree (group signal plus every /proc-enumerated
   *   descendant that daemonized out of the group), then a bounded 2s
   *   follow-up SIGKILL. The root and the captured descendants are retained
   *   by start-time identity in the exit-sweep registry until a sweep
   *   observes them gone, so a root that traps SIGTERM survives the
   *   close-time signal only until the process-exit hook kills it by
   *   identity. A reused pid (different start time) is never signaled.
   * - macOS and other non-Linux POSIX: no /proc, so no kernel identity
   *   exists to verify a delayed signal against — an identity-less root is
   *   never retained (the child exit event alone cannot make a delayed
   *   signal safe: libuv may deliver it after other pending events). The
   *   still-owned process group is instead killed synchronously and
   *   bounded (SIGTERM, ≤250ms grace, then SIGKILL), which reaches every
   *   in-group helper even after the root exits. A helper that left the
   *   group AND whose root already exited is not reachable by RocKIT on
   *   these platforms — the documented limit.
   * - Windows: `taskkill /T` walks the process tree by parentage and forces
   *   termination, so a trapping root cannot survive it; a detached process
   *   whose parent already exited is not reachable.
   * - A descendant that daemonized out of the process group is captured by
   *   identity while the root is alive: before a protocol close (the
   *   session/close handshake) and by the periodic descendant watch (every
   *   {@link DESCENDANT_WATCH_INTERVAL_MS} while the root lives), so a
   *   helper spawned during a turn whose root then crashes is still killed
   *   at the crash handling, close, or shutdown — by identity, never by a
   *   recycled pid. Exact remaining limit: a descendant that first appears
   *   in the window between the last watch tick before an unannounced root
   *   crash and the crash itself, observed by no later tick, cannot be
   *   reached afterwards — the crash reparents it (no /proc walk can find
   *   it), its pid was never identity-captured, and no other scan could
   *   distinguish it from unrelated processes without risking them. The
   *   watch bounds that unobserved window to the interval above.
   * - A descendant spawned after the Linux SIGTERM snapshot can survive the
   *   follow-up; the retained identities are re-killed by the exit sweep,
   *   and the synchronous shutdown kill (`killTreeSync`) is the harder
   *   bound.
   * - An already-exited root is never signaled or retained again: its pid
   *   may have been recycled, so disposal of a dead chat does nothing by
   *   pid — except descendants captured before a protocol close
   *   (`captureOwnedDescendants`), which a self-exiting root leaves
   *   reparented; those are killed by their verified identity here.
   * - A force-quit of the RocKIT backend itself (SIGKILL) runs no user-space
   *   cleanup at all, so owned agent processes outlive it — identical to
   *   any other child process.
   */
  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true
    this.stopDescendantWatch()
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
      // Snapshot the root identity while the tree is alive. With a start
      // time (Linux) the graceful retained path below runs; without one
      // there is no identity a later signal could verify, so the group is
      // killed synchronously right here — while the root is known live and
      // its pid (the group id) cannot have been recycled.
      const rootRef = trackOwnedProcess(pid)
      if (!rootRef || !hasVerifiableProcessIdentity(rootRef)) {
        killOwnedProcessGroupSync(pid)
        return
      }
      // Every descendant that daemonized out of the process group (which a
      // group signal can never reach), captured by identity. Both the root
      // and these stay retained in the exit-sweep registry — the root until
      // its exit event releases it, the captured descendants until a sweep
      // observes them gone.
      const escapedRefs = collectDescendantPids(pid)
        .map((descendant) => trackOwnedProcess(descendant))
        .filter((ref): ref is OwnedProcessRef => ref !== undefined && ref.startTime !== undefined)
      this.retainedRootEntry = retainOwnedProcess(rootRef)
      const escapedEntries = escapedRefs
        .map((ref) => retainOwnedProcess(ref))
        .filter((entry): entry is RetainedOwnedProcess => entry !== undefined)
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
        // Descendants captured before a protocol close join the same
        // bounded follow-up.
        this.killCapturedDescendants('SIGKILL')
        // Retain only what is still verifiably alive; the exit sweep covers
        // a survivor (for example one that had not died yet when checked).
        pruneGoneOwnedProcesses()
      }, 2000).unref()
      return
    }
    // The root already exited: its pid may have been recycled, so nothing
    // is signaled by pid anymore. The descendants captured before the
    // protocol close that let the root exit are different: their identity
    // was verified while the root was still alive, so they are still
    // reachable — and killed — safely by that identity. Dead identities
    // are pruned (now and once more after the follow-up window) so
    // repeated self-exiting closes do not grow the retained registry.
    this.killCapturedDescendants('SIGKILL')
    if (this.capturedDescendantEntries.length > 0) {
      pruneGoneOwnedProcesses()
      scheduleRetainedPrune()
    }
  }

  /**
   * Synchronous hard kill of the whole process tree. Safe to call from a
   * process `exit` handler: it relies only on synchronous system calls and is
   * bounded on every platform. An already-exited root is never signaled: its
   * pid (and group) may have been recycled.
   *
   * Platform shapes: Linux enumerates /proc descendants (including
   * daemonized ones) and SIGKILLs them with the group; non-Linux POSIX has
   * no /proc, so the still-owned process group itself gets the SIGKILL —
   * every in-group helper dies with it, while a helper that already escaped
   * the group is the documented unreachable case; Windows uses taskkill /T.
   */
  killTreeSync(): void {
    this.disposed = true
    this.stopDescendantWatch()
    const error = new Error('JSON-RPC process disposed')
    for (const request of this.pending.values()) {
      request.reject(error)
    }
    this.pending.clear()
    liveProcesses.delete(this)
    const pid = this.child.pid
    // Descendants captured before a protocol close are killed by identity
    // in every path: the root may already have exited on that close, so
    // the /proc walk below cannot reach them anymore.
    this.killCapturedDescendants('SIGKILL')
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

  /**
   * Captures the owned descendants by identity, ahead of a protocol close
   * that may let the root process exit on its own (see
   * {@link capturedDescendantEntries}), and — through the periodic
   * descendant watch — during the connection's whole lifetime. The capture
   * walks /proc while the root is still alive, so a helper the root
   * daemonized into its own process group is found by parentage exactly
   * once — after the root exits on the close (or crashes mid-turn), no walk
   * could reach it anymore. Only verifiable (start-time) identities are
   * captured, matching the retained-registry rule; on platforms without
   * /proc nothing is captured and the close keeps its documented platform
   * limits.
   *
   * Entries whose identity no longer verifies (the helper died and its pid
   * may even have been reused) are released first, so a recycled pid can
   * never mask a genuinely new descendant from being captured, and dead
   * identities do not accumulate between captures.
   */
  captureOwnedDescendants(): void {
    if (this.disposed || this.childExited) {
      return
    }
    const pid = this.child.pid
    if (!pid) {
      return
    }
    if (this.capturedDescendantEntries.length > 0) {
      this.capturedDescendantEntries = this.capturedDescendantEntries.filter((entry) => {
        if (isSameOwnedProcess(entry.ref)) {
          return true
        }
        releaseOwnedProcess(entry)
        return false
      })
    }
    const known = new Set(this.capturedDescendantEntries.map((entry) => entry.ref.pid))
    const refs = collectDescendantPids(pid)
      .map((descendant) => trackOwnedProcess(descendant))
      .filter(
        (ref): ref is OwnedProcessRef => ref !== undefined && ref.startTime !== undefined,
      )
    for (const ref of refs) {
      if (known.has(ref.pid)) {
        continue
      }
      const entry = retainOwnedProcess(ref)
      if (entry) {
        this.capturedDescendantEntries.push(entry)
      }
    }
  }

  /** Identity-checked kill of the descendants captured before a close. */
  protected killCapturedDescendants(signal: NodeJS.Signals): void {
    for (const entry of this.capturedDescendantEntries) {
      killOwnedProcess(entry, signal)
    }
  }

  protected write(message: JsonRpcMessage): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  protected handleStdout(chunk: Buffer): void {
    this.stdoutBuffer += this.stdoutDecoder.write(chunk)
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
      let message: JsonRpcMessage
      try {
        message = JSON.parse(trimmed) as JsonRpcMessage
      } catch {
        this.emit('stderr', trimmed)
        continue
      }
      try {
        this.handleMessage(message)
      } catch (error) {
        // A handler failure must surface as an error, not masquerade as
        // unparsed protocol text in the chat activity list.
        this.emit('error', error instanceof Error ? error : new Error(String(error)))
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
